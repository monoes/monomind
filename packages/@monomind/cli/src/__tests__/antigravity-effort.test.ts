import { describe, expect, it } from 'vitest';
import type { AgentRunArgs } from '../orgrt/agent-runner.js';
import { buildAgyCliArgs } from '../orgrt/antigravity-runner-helpers.js';

function baseArgs(overrides: Partial<AgentRunArgs> = {}): AgentRunArgs {
  return {
    cwd: '/tmp',
    maxTurns: 10,
    prompt: (async function* () {})(),
    systemPrompt: '',
    tools: [],
    env: {},
    ...overrides,
  };
}

function effortFlag(cliArgs: string[]): string | undefined {
  const idx = cliArgs.indexOf('--effort');
  return idx >= 0 ? cliArgs[idx + 1] : undefined;
}

describe('buildAgyCliArgs per-model effort mapping', () => {
  it('passes xhigh for models known to offer xhigh (Neon, Helium, Hydrogen)', () => {
    for (const model of [
      'gemini-4-neon-high',
      'gemini-4-neon',
      'gemini-helium-medium',
      'gemini-helium',
      'gemini-4-hydrogen-low',
    ]) {
      expect(effortFlag(buildAgyCliArgs(baseArgs({ model, effort: 'xhigh' }), undefined))).toBe(
        'xhigh',
      );
    }
  });

  it('rounds xhigh down to high for models that do not offer xhigh or when model is omitted', () => {
    for (const model of [
      'gemini-4-carbon-high',
      'gemini-4-argon-high',
      'gemini-3.8-flash-high',
      'gemini-3.1-pro-high',
      undefined,
    ]) {
      expect(effortFlag(buildAgyCliArgs(baseArgs({ model, effort: 'xhigh' }), undefined))).toBe(
        'high',
      );
    }
  });

  it('rounds off down to low when the model is not known to offer none', () => {
    for (const model of ['gemini-4-neon-high', 'gemini-4-carbon-high', undefined]) {
      expect(effortFlag(buildAgyCliArgs(baseArgs({ model, effort: 'off' }), undefined))).toBe(
        'low',
      );
    }
  });

  it('passes none when the model explicitly ends with -none', () => {
    expect(
      effortFlag(
        buildAgyCliArgs(baseArgs({ model: 'gemini-flash-none', effort: 'off' }), undefined),
      ),
    ).toBe('none');
  });

  it('uses the cached antigravity model catalog when present for that model family', () => {
    const catalog = [
      'custom-model-none',
      'custom-model-low',
      'custom-model-high',
      'custom-model-xhigh',
      'gemini-4-neon-low',
      'gemini-4-neon-high',
    ];
    expect(
      effortFlag(
        buildAgyCliArgs(
          baseArgs({ model: 'custom-model-high', effort: 'off' }),
          undefined,
          catalog,
        ),
      ),
    ).toBe('none');
    expect(
      effortFlag(
        buildAgyCliArgs(
          baseArgs({ model: 'custom-model-high', effort: 'xhigh' }),
          undefined,
          catalog,
        ),
      ),
    ).toBe('xhigh');
    // When the live catalog for a family omits -xhigh, respect the catalog and fall back to high.
    expect(
      effortFlag(
        buildAgyCliArgs(
          baseArgs({ model: 'gemini-4-neon-high', effort: 'xhigh' }),
          undefined,
          catalog,
        ),
      ),
    ).toBe('high');
  });
});
