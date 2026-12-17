import { EventEmitter } from 'node:events';
import { basename, extname, join, relative, resolve } from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import { isSupportedExtension } from '../parsers/loader.js';
import { readIndexScope } from '../pipeline/index-scope.js';
import { monomindDir } from '../setup-dir.js';
import { closeDb, openDb } from '../storage/db.js';
import type { PipelineProgress } from '../types.js';
import { createRebuildQueue, describeRebuildEvent } from './rebuild-queue.js';

/** Tested against '/'-separated paths relative to the watched repo root. */
const IGNORED_RELATIVE_PATHS = [
  /(^|\/)\../, // dotfiles
  /node_modules/,
  /\.monomind/,
  /dist\//,
  /build\//,
];

/** The documents a build parses (the docs-parse and pdf-parse phases). */
const DOCUMENT_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.pdf']);

/** A build writes its report: rebuilding for that change would never end. */
function isBuildReport(repoPath: string, filePath: string): boolean {
  if (basename(filePath) === 'GRAPH_REPORT.md') return true;
  const custom = process.env.MONOGRAPH_REPORT_PATH;
  return Boolean(custom) && resolve(filePath) === resolve(repoPath, custom as string);
}

/** Whether the stored index under `repoPath` leaves documents out. */
function isCodeOnlyIndex(repoPath: string): boolean {
  try {
    const db = openDb(join(monomindDir(repoPath), 'monograph.db'), { fileMustExist: true });
    try {
      return readIndexScope(db) === 'code';
    } finally {
      closeDb(db);
    }
  } catch {
    return false; // no index yet: a first build includes documents
  }
}

export interface WatcherOptions {
  debounceMs?: number; // default 3000ms
  /** The scope the rebuilds ask for; unstated, they keep the index's stored one. */
  codeOnly?: boolean;
  /** Creates the file watcher; defaults to chokidar.watch. Injected by tests. */
  watchFn?: (paths: string, options: ChokidarOptions) => FSWatcher;
}

type ChokidarOptions = NonNullable<Parameters<typeof chokidar.watch>[1]>;

/** Explains a watch setup failure: Node reports a denied fs.watch as EMFILE. */
export function describeWatchFailure(err: unknown): string {
  const code = (err as { code?: string } | null)?.code;
  const raw = err instanceof Error ? err.message : String(err);
  if (code === 'EMFILE' || code === 'ENOSPC') {
    return (
      `${raw}. Either the process hit its file-watcher limit (raise ulimit -n or ` +
      'fs.inotify.max_user_watches) or a sandbox denies fs.watch: Node reports a denied ' +
      'fs.watch as EMFILE even when ulimit -n is large. Set MONOGRAPH_WATCH_POLL=1 to poll instead.'
    );
  }
  if (code === 'EPERM' || code === 'EACCES') {
    return `${raw}. fs.watch is not permitted here (a sandbox or file permissions). Set MONOGRAPH_WATCH_POLL=1 to poll instead.`;
  }
  return raw;
}

export interface WatchAsyncOptions extends WatcherOptions {
  onProgress?: (p: PipelineProgress) => void;
  force?: boolean;
  llmMaxSections?: number;
  /** Auto-stop after this many ms of no file changes. Default 30min. 0 = never. */
  idleTimeoutMs?: number;
  /** Delay before retrying a rebuild that found the build lock held. Default 2000ms. */
  retryDelayMs?: number;
}

/** Convenience: start a watcher and trigger buildAsync on every change. Returns stop() fn. */
export async function watchAsync(
  repoPath: string,
  opts: WatchAsyncOptions = {},
): Promise<{ stop: () => Promise<void> }> {
  const { buildAsync, buildIncrementalAsync } = await import('../pipeline/orchestrator.js');
  const watcher = new MonographWatcher(repoPath, {
    debounceMs: opts.debounceMs ?? 3000,
    codeOnly: opts.codeOnly,
  });

  const idleMs = opts.idleTimeoutMs ?? 30 * 60_000;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdle = (): void => {
    if (idleMs <= 0) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      opts.onProgress?.({
        phase: 'watch',
        message: `No changes for ${Math.round(idleMs / 60_000)}min — auto-stopping watcher.`,
      });
      watcher.stop().catch(() => {});
    }, idleMs);
    (idleTimer as { unref?: () => void }).unref?.();
  };

  // After 60s of no incremental activity, run a full rebuild to refresh
  // aggregate phases (communities, god-nodes, surprises, churn, report).
  const FULL_REBUILD_IDLE_MS = 60_000;
  let fullRebuildTimer: ReturnType<typeof setTimeout> | null = null;
  let incrementalSinceLastFull = false;
  const scheduleFullRebuild = (): void => {
    if (fullRebuildTimer) clearTimeout(fullRebuildTimer);
    fullRebuildTimer = setTimeout(async () => {
      if (!incrementalSinceLastFull) return;
      incrementalSinceLastFull = false;
      opts.onProgress?.({
        phase: 'watch',
        message: 'Deferred full rebuild for aggregate analysis...',
      });
      try {
        await buildAsync(repoPath, {
          onProgress: opts.onProgress,
          codeOnly: opts.codeOnly,
          llmMaxSections: opts.llmMaxSections ?? 0,
        });
        opts.onProgress?.({ phase: 'watch', message: 'Full rebuild complete.' });
      } catch (err) {
        watcher.emit('monograph:error', err);
      }
    }, FULL_REBUILD_IDLE_MS);
    (fullRebuildTimer as { unref?: () => void }).unref?.();
  };

  const queue = createRebuildQueue({
    retryDelayMs: opts.retryDelayMs,
    build: (batch) =>
      buildIncrementalAsync(repoPath, batch, {
        onProgress: opts.onProgress,
        force: opts.force,
        codeOnly: opts.codeOnly,
        llmMaxSections: opts.llmMaxSections ?? 0,
      }),
    onEvent: (e) => {
      if (e.kind === 'built') {
        incrementalSinceLastFull = true;
        scheduleFullRebuild();
      } else if (e.kind === 'failed') {
        watcher.emit('monograph:error', e.error);
      }
      opts.onProgress?.({ phase: 'watch', message: describeRebuildEvent(e, repoPath) });
    },
  });
  watcher.on('monograph:updated', (files: string[]) => {
    resetIdle();
    queue.enqueue(files);
  });

  watcher.on('monograph:warn', (message: string) => opts.onProgress?.({ phase: 'watch', message }));
  await watcher.start();
  resetIdle();
  return {
    stop: async () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (fullRebuildTimer) clearTimeout(fullRebuildTimer);
      queue.stop();
      await watcher.stop();
    },
  };
}

export class MonographWatcher extends EventEmitter {
  private watcher: FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingChanges = new Set<string>();
  private readonly debounceMs: number;
  private readonly codeOnly: boolean | undefined;
  private readonly watchFn: NonNullable<WatcherOptions['watchFn']>;

  constructor(
    private readonly repoPath: string,
    opts: WatcherOptions = {},
  ) {
    super();
    this.debounceMs = opts.debounceMs ?? 3000;
    this.codeOnly = opts.codeOnly;
    this.watchFn = opts.watchFn ?? ((p, o) => chokidar.watch(p, o));
  }

  async start(): Promise<void> {
    // FSEvents works natively on macOS — polling the whole tree every second is
    // far more expensive (especially on external/exFAT volumes). Poll only when
    // explicitly requested via env (e.g. network mounts where events don't fire).
    const poll = process.env.MONOGRAPH_WATCH_POLL === '1';
    try {
      await this.startWatching(poll);
    } catch (err) {
      if (poll) throw new Error(`Cannot watch ${this.repoPath}: ${describeWatchFailure(err)}`);
      // fs.watch refused (limit hit, or a sandbox denying it): poll instead.
      this.emit(
        'monograph:warn',
        `File events unavailable (${describeWatchFailure(err)}) — falling back to polling.`,
      );
      try {
        await this.startWatching(true);
      } catch (err2) {
        throw new Error(`Cannot watch ${this.repoPath}: ${describeWatchFailure(err2)}`);
      }
    }
  }

  private async startWatching(usePolling: boolean): Promise<void> {
    // chokidar tests `ignored` against the full path, so match on the path
    // relative to the repo root — otherwise a repo under a dot-directory or a
    // `build/`/`dist/` ancestor has every file ignored (#255).
    const w = this.watchFn(this.repoPath, {
      ignored: (p: string) => {
        const rel = relative(this.repoPath, p).replace(/\\/g, '/');
        return IGNORED_RELATIVE_PATHS.some((re) => re.test(rel));
      },
      persistent: true,
      ignoreInitial: true,
      usePolling,
      interval: usePolling ? 1000 : undefined,
    });
    this.watcher = w;

    w.on('change', (path: string) => this.handleChange(path));
    w.on('add', (path: string) => this.handleChange(path));
    w.on('unlink', (path: string) => this.handleChange(path));

    // An error before 'ready' means the watch could not be set up (no 'ready'
    // would ever follow); after it, the error is reported and watching goes on.
    await new Promise<void>((resolve, reject) => {
      let ready = false;
      w.on('error', (err: unknown) => {
        if (ready) {
          this.emit('monograph:error', err);
          return;
        }
        this.watcher = null;
        Promise.resolve(w.close())
          .catch(() => {})
          .then(() => reject(err));
      });
      w.once('ready', () => {
        ready = true;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.watcher) await this.watcher.close();
    this.watcher = null;
  }

  private handleChange(filePath: string): void {
    if (isBuildReport(this.repoPath, filePath)) return;
    const ext = extname(filePath);
    if (!isSupportedExtension(ext) && !DOCUMENT_EXTENSIONS.has(ext.toLowerCase())) return;

    this.pendingChanges.add(filePath);

    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      const changed = this.indexed([...this.pendingChanges]);
      this.pendingChanges.clear();
      if (changed.length > 0) this.emit('monograph:updated', changed);
    }, this.debounceMs);
  }

  /** The changed files a rebuild would index: a code-only one holds no documents. */
  private indexed(files: string[]): string[] {
    const code = files.filter((f) => isSupportedExtension(extname(f)));
    if (code.length === files.length) return files;
    return (this.codeOnly ?? isCodeOnlyIndex(this.repoPath)) ? code : files;
  }
}
