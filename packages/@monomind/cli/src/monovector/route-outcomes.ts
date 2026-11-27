/**
 * Per-route outcome records — the join between a routing recommendation and
 * what actually happened. This is the foundation for routing-accuracy metrics
 * and for giving SONA a real training label.
 */
import { randomUUID } from 'node:crypto';
import { promises as fs, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Refuse to read files larger than this to prevent OOM. */
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB

/** Cap string fields stored in each record to prevent file bloat. */
const MAX_FIELD_LEN = 500;

export interface RouteOutcomeRecord {
  routeId: string;
  ts: number;
  task: string;
  recommendedAgent: string;
  routingMethod: string; // 'keyword' | 'neural-augmented' | 'native-hnsw' | etc.
  confidence: number;
  learningMode: 'native' | 'js'; // whether native @monoes was active
  // Decision-provider metering (jev-providers.cjs); absent on older lines and
  // on keyword routes. Tokens/cost are absent when the provider reports none.
  provider?: string | null;
  latencyMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  // Joined at post-task:
  agentActuallyUsed?: string;
  measuredSuccess?: boolean;
  quality?: number;
}

function storePath(baseDir: string): string {
  return join(baseDir, 'route-outcomes.jsonl');
}

/** Maximum number of records to keep in route-outcomes.jsonl.
 *  computeRoutingAccuracy only ever reads the last 100 records, so anything
 *  older is dead weight. Keeping 500 gives a comfortable buffer while bounding
 *  the file size and keeping joinOutcome's full-file rewrite cheap. */
const MAX_ROUTE_RECORDS = 500;

/** Conservative estimate of bytes per record (capped fields + JSON overhead).
 *  Used to gate whether a stat-only check can rule out a trim pass.
 *  Actual records are ~200-400 bytes; 600 gives a 2× safety margin so we
 *  never skip a needed trim, only unnecessary reads. */
const APPROX_BYTES_PER_RECORD = 600;

/** The prompt hook (.claude/helpers/utils/outcomes-log.cjs) appends to and
 *  rewrites this same file. Both follow the same rules: only the holder of the
 *  lock file (O_EXCL create, broken when older than LOCK_STALE_MS and its
 *  holder is gone) writes it, and a record whose writer cannot get the lock is
 *  parked in route-outcomes.pending/ for the next holder, so a rewrite never
 *  drops it. */
const LOCK_WAIT_MS = 1000;
const LOCK_STALE_MS = 10_000;

/** True when the lock names another process that is still running. */
async function heldByLiveProcess(lock: string): Promise<boolean> {
  const pid = Number(await fs.readFile(lock, 'utf8').catch(() => ''));
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function claimLock(lock: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fs.writeFile(lock, String(process.pid), { flag: 'wx' });
      return true;
    } catch {
      const st = await fs.stat(lock).catch(() => null);
      if (!st) continue;
      if (Date.now() - st.mtimeMs < LOCK_STALE_MS || (await heldByLiveProcess(lock))) return false;
      const claimed = `${lock}.${process.pid}.${Date.now()}.stale`;
      if (
        !(await fs.rename(lock, claimed).then(
          () => true,
          () => false,
        ))
      )
        continue;
      await fs.unlink(claimed).catch(() => {});
    }
  }
  return false;
}

const pendingDir = (path: string): string => join(dirname(path), 'route-outcomes.pending');

async function park(path: string, rec: RouteOutcomeRecord): Promise<void> {
  const dir = pendingDir(path);
  await fs.mkdir(dir, { recursive: true });
  const file = join(dir, `${Date.now()}-${process.pid}-${randomUUID()}.json`);
  await fs.writeFile(`${file}.tmp`, JSON.stringify({ append: rec }), 'utf8');
  await fs.rename(`${file}.tmp`, file);
}

/** Append the parked records, oldest first. Lock holder only. The hook's
 *  parked joins stay for the hook to apply. */
async function appendParked(path: string): Promise<void> {
  const dir = pendingDir(path);
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const parked = join(dir, name);
    try {
      const { append } = JSON.parse(await fs.readFile(parked, 'utf8'));
      if (!append) continue;
      await fs.appendFile(path, `${JSON.stringify(append)}\n`, 'utf8');
      await fs.unlink(parked);
    } catch {
      /* stays parked for the next holder */
    }
  }
}

/** Run `fn` holding route-outcomes.jsonl.lock; resolves to undefined without
 *  running it when the lock stays held for LOCK_WAIT_MS. */
async function withLock<T>(path: string, fn: () => Promise<T>): Promise<T | undefined> {
  const lock = `${path}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let locked = await claimLock(lock);
  while (!locked && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2 + Math.floor(Math.random() * 4)));
    locked = await claimLock(lock);
  }
  if (!locked) return undefined;
  try {
    await appendParked(path);
    return await fn();
  } finally {
    const owner = await fs.readFile(lock, 'utf8').catch(() => '');
    if (Number(owner) === process.pid) await fs.unlink(lock).catch(() => {});
  }
}

/** Append a route recommendation (pre-outcome). Opportunistically trims the
 *  file to MAX_ROUTE_RECORDS lines to prevent unbounded growth. */
export async function recordRoute(baseDir: string, rec: RouteOutcomeRecord): Promise<void> {
  try {
    await fs.mkdir(baseDir, { recursive: true });
    const path = storePath(baseDir);
    // Cap string fields to prevent individual records from bloating the file.
    const safeRec: RouteOutcomeRecord = {
      ...rec,
      routeId: rec.routeId.slice(0, MAX_FIELD_LEN),
      task: rec.task.slice(0, MAX_FIELD_LEN),
      recommendedAgent: rec.recommendedAgent.slice(0, MAX_FIELD_LEN),
      routingMethod: rec.routingMethod.slice(0, 64),
    };
    const written = await withLock(path, async () => {
      await fs.appendFile(path, `${JSON.stringify(safeRec)}\n`, 'utf8');
      // Opportunistic trim: only read the file when it is large enough to
      // plausibly contain more than MAX_ROUTE_RECORDS lines.  The stat() call
      // is cheap (metadata-only); skipping the full read on the common path
      // avoids O(file-size) I/O on every routing call.
      const fileStat = await fs.stat(path).catch(() => null);
      if (fileStat && fileStat.size > MAX_ROUTE_RECORDS * APPROX_BYTES_PER_RECORD) {
        const content = await fs.readFile(path, 'utf8').catch(() => '');
        const lines = content.trim().split('\n').filter(Boolean);
        if (lines.length > MAX_ROUTE_RECORDS) {
          await fs.writeFile(path, `${lines.slice(-MAX_ROUTE_RECORDS).join('\n')}\n`, 'utf8');
        }
      }
      return true;
    });
    if (!written) await park(path, safeRec);
  } catch {
    // Non-fatal — telemetry must never break routing
  }
}

/** Join outcome data onto the most recent matching route record by routeId. */
export async function joinOutcome(
  baseDir: string,
  routeId: string,
  outcome: { agentActuallyUsed?: string; measuredSuccess?: boolean; quality?: number },
): Promise<void> {
  try {
    const path = storePath(baseDir);
    try {
      if (statSync(path).size > MAX_FILE_BYTES) return;
    } catch {
      /* file absent */
    }
    await withLock(path, async () => {
      const content = await fs.readFile(path, 'utf8').catch(() => '');
      if (!content) return;
      const lines = content.trim().split('\n');
      // Find the last record with this routeId and merge outcome
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const rec = JSON.parse(lines[i]) as RouteOutcomeRecord;
          if (rec.routeId === routeId) {
            lines[i] = JSON.stringify({ ...rec, ...outcome });
            break;
          }
        } catch {
          /* skip malformed line */
        }
      }
      await fs.writeFile(path, `${lines.join('\n')}\n`, 'utf8');
    });
  } catch {
    // Non-fatal
  }
}

/**
 * Join an outcome to the most recent route record that has no measured outcome yet.
 * Used when the caller does not thread an explicit routeId — auto-correlates the
 * latest recommendation to the next task completion. Returns the joined routeId or null.
 */
export async function joinLatestUnresolved(
  baseDir: string,
  outcome: { agentActuallyUsed?: string; measuredSuccess?: boolean; quality?: number },
  maxAgeMs = 600_000, // only correlate within 10 minutes to avoid stale joins
): Promise<string | null> {
  try {
    const path = storePath(baseDir);
    try {
      if (statSync(path).size > MAX_FILE_BYTES) return null;
    } catch {
      /* file absent */
    }
    const joined = await withLock(path, async (): Promise<string | null> => {
      const content = await fs.readFile(path, 'utf8').catch(() => '');
      if (!content) return null;
      const lines = content.trim().split('\n');
      const now = Date.now();
      for (let i = lines.length - 1; i >= 0; i--) {
        let rec: RouteOutcomeRecord;
        try {
          rec = JSON.parse(lines[i]) as RouteOutcomeRecord;
        } catch {
          continue; // skip malformed
        }
        // Skip already-joined records
        if (typeof rec.measuredSuccess === 'boolean') continue;
        // Skip stale records beyond the correlation window
        if (now - rec.ts > maxAgeMs) return null;
        lines[i] = JSON.stringify({ ...rec, ...outcome });
        await fs.writeFile(path, `${lines.join('\n')}\n`, 'utf8');
        return rec.routeId;
      }
      return null;
    });
    return joined ?? null;
  } catch {
    return null;
  }
}

/** Read all outcome records (for metrics). */
export async function readOutcomes(baseDir: string): Promise<RouteOutcomeRecord[]> {
  try {
    const p = storePath(baseDir);
    try {
      if (statSync(p).size > MAX_FILE_BYTES) return [];
    } catch {
      /* file absent */
    }
    const content = await fs.readFile(p, 'utf8').catch(() => '');
    if (!content) return [];
    return content
      .trim()
      .split('\n')
      .map((l) => {
        try {
          return JSON.parse(l) as RouteOutcomeRecord;
        } catch {
          return null;
        }
      })
      .filter((r): r is RouteOutcomeRecord => r !== null);
  } catch {
    return [];
  }
}

export interface RoutingAccuracy {
  window: number; // how many recent records considered
  totalWithOutcome: number; // records that have measuredSuccess joined
  accuracy: number | null; // successes / totalWithOutcome, null if no data
  byMode: { native: number | null; js: number | null }; // accuracy split by learningMode
  recentVsPrior: number | null; // delta: recent-half accuracy minus prior-half (trend)
}

/**
 * Compute routing accuracy over the most recent N records that have a joined outcome.
 * accuracy = fraction of records whose joined outcome reports measuredSuccess === true.
 * (agentActuallyUsed is recorded per row but not required to match the recommendation;
 * the success label already reflects whether the chosen routing worked out.)
 */
export async function computeRoutingAccuracy(
  baseDir: string,
  window = 100,
): Promise<RoutingAccuracy> {
  const all = await readOutcomes(baseDir);
  // Only records with a measured outcome count
  const withOutcome = all.filter((r) => typeof r.measuredSuccess === 'boolean').slice(-window);
  const n = withOutcome.length;
  if (n === 0) {
    return {
      window,
      totalWithOutcome: 0,
      accuracy: null,
      byMode: { native: null, js: null },
      recentVsPrior: null,
    };
  }
  const succ = (recs: typeof withOutcome) =>
    recs.length ? recs.filter((r) => r.measuredSuccess).length / recs.length : null;
  const native = withOutcome.filter((r) => r.learningMode === 'native');
  const js = withOutcome.filter((r) => r.learningMode === 'js');
  const mid = Math.floor(n / 2);
  const prior = succ(withOutcome.slice(0, mid));
  const recent = succ(withOutcome.slice(mid));
  return {
    window,
    totalWithOutcome: n,
    accuracy: succ(withOutcome),
    byMode: { native: succ(native), js: succ(js) },
    recentVsPrior: recent !== null && prior !== null ? recent - prior : null,
  };
}

/** Fraction of joined routes where the agent actually used matched the recommendation. */
export async function computeAdherence(
  baseDir: string,
  window = 100,
): Promise<{ adherence: number | null; sample: number }> {
  const all = await readOutcomes(baseDir);
  const joined = all.filter((r) => r.agentActuallyUsed && r.recommendedAgent).slice(-window);
  if (joined.length === 0) return { adherence: null, sample: 0 };
  const matches = joined.filter((r) => r.agentActuallyUsed === r.recommendedAgent).length;
  return { adherence: matches / joined.length, sample: joined.length };
}
