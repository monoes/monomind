/**
 * @huggingface/transformers (and onnxruntime, ~400 MB) is no longer a
 * dependency of the published CLI: it loads through the first-use installer.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPTIONAL_DEPENDENCIES } from '../utils/optional-deps.js';
import {
  ensureTokenizerCacheMarkers,
  loadTransformers,
  modelCacheDir,
  resetTransformersLoader,
  transformersCacheDir,
} from '../utils/transformers-loader.js';
import { notFound } from './fixtures/optional-deps-fixture.js';

const NAME = '@huggingface/transformers';
// read from the pin, so a pin refresh does not break these assertions
const PINNED = `@huggingface/transformers@${OPTIONAL_DEPENDENCIES[NAME].version}`.replaceAll(
  '.',
  '\\.',
);
let home: string;
let env: NodeJS.ProcessEnv;
const absent = (extra: Record<string, unknown> = {}) => ({
  env,
  resolveOwn: notFound,
  log: () => {},
  ...extra,
});

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'mm-tf-')));
  env = { MONOMIND_HOME: home };
  mkdirSync(join(home, 'deps'), { recursive: true, mode: 0o700 });
  resetTransformersLoader();
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('transformers is installed on first use, not with the CLI', () => {
  it('is a devDependency at the pinned version, not a dependency', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(pkg.devDependencies[NAME]).toBe(OPTIONAL_DEPENDENCIES[NAME].version);
    expect(pkg.dependencies?.[NAME]).toBeUndefined();
    expect(pkg.optionalDependencies?.[NAME]).toBeUndefined();
  });

  it('loads the pinned checkout copy (hash-verified) and exposes pipeline()', async () => {
    const hf = await loadTransformers();
    expect(typeof hf.pipeline).toBe('function');
  });

  it('install:false never downloads when the runtime is missing', async () => {
    let npmRan = false;
    await expect(
      loadTransformers({
        install: false,
        ensure: absent({ runNpm: async () => void (npmRan = true) }),
      }),
    ).rejects.toThrow(/download-embeddings/);
    expect(npmRan).toBe(false);
  });

  it('MONOMIND_NO_AUTO_INSTALL refuses and prints the manual command', async () => {
    env.MONOMIND_NO_AUTO_INSTALL = '1';
    await expect(loadTransformers({ ensure: absent() })).rejects.toThrow(
      new RegExp(`MONOMIND_NO_AUTO_INSTALL[\\s\\S]*npm install --prefix .*${PINNED}`),
    );
  });

  it('announces the download, and after a failed install waits before retrying', async () => {
    const lines: string[] = [];
    const runNpm = async () => {
      throw new Error('offline');
    };
    await expect(
      loadTransformers({ ensure: absent({ runNpm, log: (l: string) => lines.push(l) }) }),
    ).rejects.toThrow(/Could not install/);
    expect(lines.join('\n')).toMatch(new RegExp(`needs ${PINNED}`));
    let retried = false;
    await expect(
      loadTransformers({ ensure: absent({ runNpm: async () => void (retried = true) }) }),
    ).rejects.toThrow(/not retrying for an hour/);
    expect(retried).toBe(false);
  });

  it('keeps model weights outside the replaceable deps dir', () => {
    expect(modelCacheDir(env)).toBe(join(home, 'models'));
    expect(transformersCacheDir()).not.toBeNull(); // checkout copy: package .cache
  });
});

const MARKER = '.tokenizer_config.json.transformersjs_cache_version';
const MINIMAL_TOKENIZER_CONFIG = JSON.stringify({
  tokenizer_class: 'BertTokenizer',
  model_max_length: 512,
});
const MINIMAL_TOKENIZER = JSON.stringify({
  version: '1.0',
  truncation: null,
  padding: null,
  added_tokens: [],
  normalizer: null,
  pre_tokenizer: { type: 'Whitespace' },
  post_processor: null,
  decoder: null,
  model: {
    type: 'WordLevel',
    vocab: { '[UNK]': 0, hello: 1 },
    unk_token: '[UNK]',
  },
});

describe('transformers 4.4.0 tokenizer_config.json cache marker migration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes version-1 markers beside cached tokenizer_config.json files without clobbering newer ones', () => {
    const cache = join(home, 'models');
    const gte = join(cache, 'Alibaba-NLP', 'gte-modernbert-base');
    const arctic = join(cache, 'Snowflake', 'snowflake-arctic-embed-xs');
    const empty = join(cache, 'Other', 'no-tokenizer');
    mkdirSync(gte, { recursive: true });
    mkdirSync(arctic, { recursive: true });
    mkdirSync(empty, { recursive: true });
    writeFileSync(join(gte, 'tokenizer_config.json'), MINIMAL_TOKENIZER_CONFIG);
    writeFileSync(join(arctic, 'tokenizer_config.json'), MINIMAL_TOKENIZER_CONFIG);
    writeFileSync(join(arctic, MARKER), '2');

    ensureTokenizerCacheMarkers(cache);

    expect(readFileSync(join(gte, MARKER), 'utf8')).toBe('1');
    expect(readFileSync(join(arctic, MARKER), 'utf8')).toBe('2');
    expect(existsSync(join(empty, MARKER))).toBe(false);
  });

  // reason: root writes into a read-only directory, so the case cannot be set up
  it.skipIf(process.getuid?.() === 0)(
    'ignores missing or read-only cache directories without throwing',
    () => {
      expect(() => ensureTokenizerCacheMarkers(join(home, 'missing'))).not.toThrow();
      const ro = join(home, 'ro-models');
      const modelDir = join(ro, 'org', 'm');
      mkdirSync(modelDir, { recursive: true });
      writeFileSync(join(modelDir, 'tokenizer_config.json'), MINIMAL_TOKENIZER_CONFIG);
      chmodSync(modelDir, 0o555);
      try {
        expect(() => ensureTokenizerCacheMarkers(ro)).not.toThrow();
      } finally {
        chmodSync(modelDir, 0o755);
      }
    },
  );

  it('reproduces the 4.4.0 warning without a marker and silences it offline once migrated', async () => {
    const cache = join(home, 'cache-432');
    const unmigrated = join(cache, 'test-org', 'unmigrated-432');
    const migrated = join(cache, 'test-org', 'migrated-432');
    for (const dir of [unmigrated, migrated]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'tokenizer_config.json'), MINIMAL_TOKENIZER_CONFIG);
      writeFileSync(join(dir, 'tokenizer.json'), MINIMAL_TOKENIZER);
    }

    const hf = await loadTransformers({ ensure: { env: { ...env, MONOMIND_OFFLINE: '1' } } });
    const prevCacheDir = hf.env.cacheDir;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      hf.env.cacheDir = cache;
      await hf.AutoTokenizer.from_pretrained('test-org/unmigrated-432', { local_files_only: true });
      const beforeWarnings = warnSpy.mock.calls.map((c) => c.join(' '));
      expect(beforeWarnings.some((w) => w.includes('Unable to refresh'))).toBe(true);

      warnSpy.mockClear();
      ensureTokenizerCacheMarkers(cache);
      const tok = await hf.AutoTokenizer.from_pretrained('test-org/migrated-432', {
        local_files_only: true,
      });
      expect(tok).toBeDefined();
      const afterWarnings = warnSpy.mock.calls.map((c) => c.join(' '));
      expect(afterWarnings.some((w) => w.includes('Unable to refresh'))).toBe(false);
      expect(readFileSync(join(migrated, MARKER), 'utf8')).toBe('1');
    } finally {
      hf.env.cacheDir = prevCacheDir;
    }
  });

  it('migrates cached models under ~/.monomind/models automatically during loadTransformers()', async () => {
    const modelDir = join(home, 'models', 'Alibaba-NLP', 'gte-modernbert-base');
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, 'tokenizer_config.json'), MINIMAL_TOKENIZER_CONFIG);
    const fakePkg = join(home, 'fake-tf');
    mkdirSync(fakePkg, { recursive: true });
    writeFileSync(
      join(fakePkg, 'package.json'),
      JSON.stringify({ name: NAME, version: OPTIONAL_DEPENDENCIES[NAME].version, type: 'module' }),
    );
    const fakeEntry = join(fakePkg, 'index.mjs');
    writeFileSync(
      fakeEntry,
      `export const env = { cacheDir: ${JSON.stringify(join(home, 'deps', 'transformers', '.cache'))} }; export function pipeline() {}\n`,
    );
    await loadTransformers({
      ensure: {
        env: { ...env, MONOMIND_OFFLINE: '1' },
        resolveOwn: () => fakeEntry,
        pins: {},
      },
    });
    expect(readFileSync(join(modelDir, MARKER), 'utf8')).toBe('1');
  });
});
