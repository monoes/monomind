// Models are never older than the newest one known: defaults, tiers and pins
// resolve to the newest of the live catalog and a maintained floor.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  currentModel,
  LATEST_FLOOR,
  latestModel,
  newestModel,
  outdatedModelHint,
  parseModelId,
  readCatalog,
  recordCatalog,
  refreshLatestModels,
} from '../latest-models.js';
import { isBlockedModel } from '../model-guard.js';
import { BUILTIN_COST_TIERS } from '../orgrt/cost-tier.js';
import { resolveModel } from '../orgrt/session-prompt.js';
import { OrgDefSchema } from '../orgrt/types.js';
import { checklistFindings } from '../orgrt/validate-checklist.js';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'latest-models-'));
  file = join(dir, 'latest-models.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('parseModelId', () => {
  it('reads runtime, family and version from the three vendors', () => {
    expect(parseModelId('claude-opus-5-5')).toEqual({
      runtime: 'claude',
      family: 'opus',
      version: [5, 5],
    });
    expect(parseModelId('claude-sonnet-5')).toEqual({
      runtime: 'claude',
      family: 'sonnet',
      version: [5, 0],
    });
    expect(parseModelId('claude-haiku-4-5-20251001')).toEqual({
      runtime: 'claude',
      family: 'haiku',
      version: [4, 5],
    });
    expect(parseModelId('claude-sonnet-4-20250514')).toEqual({
      runtime: 'claude',
      family: 'sonnet',
      version: [4, 0],
    });
    expect(parseModelId('gpt-5.6-terra')).toEqual({
      runtime: 'codex',
      family: 'terra',
      version: [5, 6],
    });
    expect(parseModelId('gpt-6-sol')).toEqual({ runtime: 'codex', family: 'sol', version: [6, 0] });
    expect(parseModelId('gpt-6.1-sol')).toEqual({
      runtime: 'codex',
      family: 'sol',
      version: [6, 1],
    });
    expect(parseModelId('gpt-6.1-terra')).toEqual({
      runtime: 'codex',
      family: 'terra',
      version: [6, 1],
    });
    expect(parseModelId('gemini-3.8-flash-high')).toEqual({
      runtime: 'antigravity',
      family: 'flash-high',
      version: [3, 8],
    });
    expect(parseModelId('gemini-4-neon-xhigh')).toEqual({
      runtime: 'antigravity',
      family: 'neon-xhigh',
      version: [4, 0],
    });
    expect(parseModelId('gemini-helium-high')).toEqual({
      runtime: 'antigravity',
      family: 'helium-high',
      version: [0, 0],
    });
    expect(parseModelId('gemini-4-carbon-medium')).toEqual({
      runtime: 'antigravity',
      family: 'carbon-medium',
      version: [4, 0],
    });
    expect(parseModelId('gemini-4-hydrogen-low')).toEqual({
      runtime: 'antigravity',
      family: 'hydrogen-low',
      version: [4, 0],
    });
  });

  it('returns null for names it does not know', () => {
    for (const id of ['default', 'opus', 'kimi-code/k3', 'glm-5.2', 'gpt-5.5', '']) {
      expect(parseModelId(id), id).toBeNull();
    }
  });
});

describe('newestModel', () => {
  it('picks the highest version in a family, skipping other families and blocked models', () => {
    const ids = [
      'claude-sonnet-5',
      'claude-sonnet-5-5',
      'claude-sonnet-4-6',
      'claude-opus-5-5',
      'claude-fable-5-1',
    ];
    expect(newestModel(ids, 'claude', 'sonnet')).toBe('claude-sonnet-5-5');
    expect(newestModel(ids, 'claude', 'opus')).toBe('claude-opus-5-5');
    expect(newestModel(ids, 'claude', 'haiku')).toBeUndefined();
    expect(newestModel(['gpt-6-astra', 'gpt-5.6-terra'], 'codex', 'astra')).toBeUndefined();
  });

  it('compares versions numerically, not as text', () => {
    expect(newestModel(['gpt-5.9-terra', 'gpt-5.10-terra'], 'codex', 'terra')).toBe(
      'gpt-5.10-terra',
    );
  });
});

describe('latestModel', () => {
  it('uses the floor when there is no catalog', () => {
    writeFileSync(file, '{}');
    expect(latestModel('claude', 'haiku', { file })).toBe(LATEST_FLOOR.claude.haiku);
    expect(latestModel('codex', 'terra', { file })).toBe('gpt-5.6-terra');
    expect(latestModel('antigravity', 'helium-high', { file })).toBe('gemini-helium-high');
  });

  it('takes a newer catalog entry over the floor', () => {
    writeFileSync(
      file,
      JSON.stringify({ claude: ['claude-sonnet-5-7'], codex: ['gpt-6.1-terra'] }),
    );
    expect(latestModel('claude', 'sonnet', { file })).toBe('claude-sonnet-5-7');
    expect(latestModel('codex', 'terra', { file })).toBe('gpt-6.1-terra');
  });

  it('keeps the floor when the catalog lags behind it (the local Haiku alias is 4.5)', () => {
    writeFileSync(file, JSON.stringify({ claude: ['claude-haiku-4-5-20251001'] }));
    expect(latestModel('claude', 'haiku', { file })).toBe('claude-haiku-5-5');
  });

  it('survives a missing or corrupt cache file', () => {
    expect(latestModel('claude', 'opus', { file: join(dir, 'absent.json') })).toBe(
      LATEST_FLOOR.claude.opus,
    );
    writeFileSync(file, '{not json');
    expect(latestModel('claude', 'opus', { file })).toBe(LATEST_FLOOR.claude.opus);
  });

  it('the floor holds the newest known models, and only Fable is blocked', () => {
    expect(LATEST_FLOOR.claude).toEqual({
      opus: 'claude-opus-5-6',
      sonnet: 'claude-sonnet-5-6',
      haiku: 'claude-haiku-5-5',
      fable: 'claude-fable-5-1',
    });
    expect(LATEST_FLOOR.codex.terra).toBe('gpt-5.6-terra');
    expect(LATEST_FLOOR.antigravity['flash-high']).toBe('gemini-3.8-flash-high');
    expect(LATEST_FLOOR.antigravity['helium-high']).toBe('gemini-helium-high');
    for (const runtime of Object.values(LATEST_FLOOR)) {
      for (const [family, id] of Object.entries(runtime)) {
        // Fable is there to judge a pinned one (#857); latestModel never returns it.
        expect(isBlockedModel(id)).toBe(family === 'fable');
      }
    }
  });
});

describe('refreshLatestModels', () => {
  it('stores each runtime catalog, without blocked models', async () => {
    await refreshLatestModels({
      file,
      now: () => 1000,
      list: async (runtime) =>
        runtime === 'claude'
          ? ['claude-sonnet-5-5', 'claude-fable-5-1', 'sonnet']
          : runtime === 'codex'
            ? ['gpt-6-astra', 'gpt-5.6-terra']
            : ['gemini-3.8-flash-high'],
    });
    expect(readCatalog(file)).toEqual({
      claude: ['claude-sonnet-5-5', 'sonnet'],
      codex: ['gpt-5.6-terra'],
      antigravity: ['gemini-3.8-flash-high'],
    });
  });

  it('keeps the old catalog for a runtime whose listing fails', async () => {
    writeFileSync(file, JSON.stringify({ codex: ['gpt-5.7-terra'] }));
    await refreshLatestModels({
      file,
      list: async (runtime) => {
        if (runtime === 'codex') throw new Error('offline');
        return ['claude-sonnet-5-5'];
      },
    });
    expect(readCatalog(file).codex).toEqual(['gpt-5.7-terra']);
    expect(readCatalog(file).claude).toEqual(['claude-sonnet-5-5']);
  });

  it('does nothing while the catalog is younger than maxAgeMs', async () => {
    await refreshLatestModels({ file, now: () => 1000, list: async () => ['claude-sonnet-5-5'] });
    const before = readFileSync(file, 'utf8');
    let called = false;
    await refreshLatestModels({
      file,
      now: () => 2000,
      maxAgeMs: 5000,
      list: async () => {
        called = true;
        return [];
      },
    });
    expect(called).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('refreshes only runtimes whose CLI version changed even when younger than maxAgeMs', async () => {
    await refreshLatestModels({
      file,
      now: () => 1000,
      list: async (r) =>
        r === 'claude' ? ['claude-sonnet-5-5'] : r === 'codex' ? ['gpt-5.6-terra'] : [],
      version: async (r) => (r === 'claude' ? '2.1.332' : r === 'codex' ? '0.9.0' : undefined),
    });
    expect(JSON.parse(readFileSync(file, 'utf8'))._versions).toEqual({
      claude: '2.1.332',
      codex: '0.9.0',
    });

    const refreshed: string[] = [];
    await refreshLatestModels({
      file,
      now: () => 2000,
      maxAgeMs: 5000,
      version: async (r) => (r === 'claude' ? '2.1.355' : r === 'codex' ? '0.9.0' : undefined),
      list: async (r) => {
        refreshed.push(r);
        return ['claude-opus-5-6', 'claude-sonnet-5-6'];
      },
    });
    expect(refreshed).toEqual(['claude']);
    expect(readCatalog(file).claude).toEqual(['claude-opus-5-6', 'claude-sonnet-5-6']);
    expect(readCatalog(file).codex).toEqual(['gpt-5.6-terra']);
    expect(JSON.parse(readFileSync(file, 'utf8'))._versions).toEqual({
      claude: '2.1.355',
      codex: '0.9.0',
    });

    // Matching versions within maxAgeMs do not refresh again.
    let calledAgain = false;
    await refreshLatestModels({
      file,
      now: () => 3000,
      maxAgeMs: 5000,
      version: async (r) => (r === 'claude' ? '2.1.355' : r === 'codex' ? '0.9.0' : undefined),
      list: async () => {
        calledAgain = true;
        return [];
      },
    });
    expect(calledAgain).toBe(false);
  });

  it('keeps old version when version-triggered listing fails so a later run retries', async () => {
    recordCatalog('claude', ['claude-sonnet-5-5'], { file, version: '2.1.332' });
    await refreshLatestModels({
      file,
      now: () => 1000,
      list: async () => ['claude-sonnet-5-5'],
      version: async (r) => (r === 'claude' ? '2.1.332' : undefined),
    });
    await refreshLatestModels({
      file,
      now: () => 2000,
      maxAgeMs: 5000,
      version: async (r) => (r === 'claude' ? '2.1.355' : undefined),
      list: async () => {
        throw new Error('offline');
      },
    });
    expect(JSON.parse(readFileSync(file, 'utf8'))._versions?.claude).toBe('2.1.332');
  });

  it('does not overwrite a fresher host-discovered catalog with an older bundled SDK version', async () => {
    recordCatalog('claude', ['claude-opus-5-7', 'claude-sonnet-5-7'], {
      file,
      version: '2.1.355',
    });
    await refreshLatestModels({
      file,
      now: () => 1000,
      list: async (r) => (r === 'codex' ? ['gpt-5.6-terra'] : []),
      version: async (r) => (r === 'claude' ? '2.1.355' : r === 'codex' ? '0.9.0' : undefined),
    });

    // Within maxAgeMs: older bundled SDK (2.1.332) must NOT trigger a downgrade refresh.
    const listedWithinTtl: string[] = [];
    await refreshLatestModels({
      file,
      now: () => 2000,
      maxAgeMs: 5000,
      version: async (r) => (r === 'claude' ? '2.1.332' : r === 'codex' ? '0.9.0' : undefined),
      list: async (r) => {
        listedWithinTtl.push(r);
        return ['claude-opus-5-5'];
      },
    });
    expect(listedWithinTtl).toEqual([]);
    expect(readCatalog(file).claude).toEqual(['claude-opus-5-7', 'claude-sonnet-5-7']);
    expect(JSON.parse(readFileSync(file, 'utf8'))._versions?.claude).toBe('2.1.355');

    // Past maxAgeMs: even on a TTL refresh, an older bundled SDK must NOT overwrite a newer version's catalog.
    await refreshLatestModels({
      file,
      now: () => 10_000,
      maxAgeMs: 5000,
      version: async (r) => (r === 'claude' ? '2.1.332' : r === 'codex' ? '0.9.0' : undefined),
      list: async (r) => (r === 'claude' ? ['claude-opus-5-5'] : ['gpt-5.6-terra']),
    });
    expect(readCatalog(file).claude).toEqual(['claude-opus-5-7', 'claude-sonnet-5-7']);
    expect(JSON.parse(readFileSync(file, 'utf8'))._versions?.claude).toBe('2.1.355');
  });
});

describe('recordCatalog', () => {
  it('persists _versions per runtime and preserves other runtimes', () => {
    recordCatalog('claude', ['claude-opus-5-6', 'claude-fable-5-1'], { file, version: '2.1.355' });
    recordCatalog('codex', ['gpt-5.6-terra'], { file, version: '0.9.1' });
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    expect(raw.claude).toEqual(['claude-opus-5-6']);
    expect(raw.codex).toEqual(['gpt-5.6-terra']);
    expect(raw._versions).toEqual({ claude: '2.1.355', codex: '0.9.1' });

    // Recording without version preserves existing _versions.
    recordCatalog('claude', ['claude-opus-5-6', 'claude-sonnet-5-6'], { file });
    expect(JSON.parse(readFileSync(file, 'utf8'))._versions).toEqual({
      claude: '2.1.355',
      codex: '0.9.1',
    });
  });
});

describe('outdatedModelHint', () => {
  it('names the newer model when a pin is older than the newest in its family', () => {
    expect(outdatedModelHint('claude-sonnet-5', { file })).toBe('claude-sonnet-5-6');
    expect(outdatedModelHint('claude-sonnet-5-5', { file })).toBe('claude-sonnet-5-6');
    expect(outdatedModelHint('claude-haiku-4-5-20251001', { file })).toBe('claude-haiku-5-5');
    expect(outdatedModelHint('claude-opus-4-8', { file })).toBe('claude-opus-5-6');
    expect(outdatedModelHint('claude-opus-5-5', { file })).toBe('claude-opus-5-6');
    expect(outdatedModelHint('gemini-3.6-flash-high', { file })).toBe('gemini-3.8-flash-high');
  });

  it('says nothing for a current pin or a name it cannot judge', () => {
    for (const id of [
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'gpt-5.6-terra',
      'gpt-6.1-terra',
      'gemini-3.8-flash-high',
      'gemini-helium-high',
      'gemini-4-helium-high',
      'gemini-4-neon-xhigh',
      'opus',
      'kimi-code/k3',
      'glm-5.2',
    ]) {
      expect(outdatedModelHint(id, { file }), id).toBeUndefined();
    }
    expect(currentModel('gpt-5.6-terra', { file })).toBe('gpt-5.6-terra');
    expect(currentModel('gpt-5.5-terra', { file })).toBe('gpt-5.6-terra');
    expect(currentModel('gemini-helium-high', { file })).toBe('gemini-helium-high');
    expect(currentModel('gemini-4-neon-xhigh', { file })).toBe('gemini-4-neon-xhigh');
  });
});

describe('where models are chosen for the user', () => {
  const role = (extra: Record<string, unknown> = {}) =>
    OrgDefSchema.parse({
      name: 't',
      goal: 'g',
      roles: [
        {
          id: 'boss',
          title: 'Boss',
          type: 'boss',
          reports_to: null,
          responsibilities: ['x'],
          ...extra,
        },
      ],
    }).roles[0];

  it('a role with no model resolves to the newest default for its runtime', () => {
    const worker = role({ type: 'specialist', reports_to: 'lead' });
    expect(resolveModel(worker, 'claude')).toBe(latestModel('claude', 'sonnet'));
    expect(resolveModel(role(), 'codex')).toBe(latestModel('codex', 'terra'));
    expect(resolveModel(role(), 'antigravity')).toBe(latestModel('antigravity', 'helium-high'));
    expect(resolveModel(role(), 'antigravity')).toBe('gemini-helium-high');
  });

  it('the built-in cost tiers are the newest opus, sonnet and haiku', () => {
    expect(BUILTIN_COST_TIERS.standard.claude.model).toBe(latestModel('claude', 'opus'));
    expect(BUILTIN_COST_TIERS.economy.claude.model).toBe(latestModel('claude', 'sonnet'));
    expect(BUILTIN_COST_TIERS.budget.claude.model).toBe(latestModel('claude', 'haiku'));
    expect(BUILTIN_COST_TIERS.budget.anthropic.model).toBe('claude-haiku-5-5');
  });

  it('org validate warns about an older pin and says which model to use', () => {
    const def = OrgDefSchema.parse({
      name: 't',
      goal: 'g',
      roles: [
        {
          id: 'boss',
          title: 'Boss',
          type: 'boss',
          reports_to: null,
          responsibilities: ['lead the work with a self-contained brief'],
          adapter_config: { model: 'claude-haiku-4-5-20251001' },
        },
      ],
    });
    const { errors, warnings } = checklistFindings(def);
    expect(errors.filter((e) => /haiku/.test(e))).toEqual([]);
    expect(
      warnings.some(
        (w) => w.includes('claude-haiku-4-5-20251001') && w.includes('claude-haiku-5-5'),
      ),
    ).toBe(true);
  });
});
