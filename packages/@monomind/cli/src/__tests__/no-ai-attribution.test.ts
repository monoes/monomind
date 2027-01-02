import { describe, expect, it } from 'vitest';
import { generateSettings } from '../init/settings-generator.js';
import { DEFAULT_INIT_OPTIONS } from '../init/types.js';
import { addMonomindAttribution } from '../init/upgrade-steps.js';
import { denyTransport } from '../orgrt/claude-deny-settings.js';

const OFF = { commit: '', pr: '', sessionUrl: false };

describe('commits carry no AI co-author unless the user asks for one', () => {
  it('init turns Claude Code attribution off', () => {
    expect((generateSettings(DEFAULT_INIT_OPTIONS) as any).attribution).toEqual(OFF);
  });

  it('upgrade adds it once to settings that do not mention attribution', () => {
    const settings: Record<string, unknown> = {};
    expect(addMonomindAttribution(settings)).toEqual([
      'attribution (no AI co-author on commits or PRs)',
    ]);
    expect(settings.attribution).toEqual(OFF);
    expect(addMonomindAttribution(settings)).toEqual([]);
  });

  it.each([{ attribution: { commit: 'x' } }, { includeCoAuthoredBy: true }])(
    'upgrade keeps the choice %o',
    (choice) => {
      const settings: Record<string, unknown> = { ...choice };
      expect(addMonomindAttribution(settings)).toEqual([]);
      expect(settings).toEqual(choice);
    },
  );

  it('org role sessions on Claude are started with it off', () => {
    expect((denyTransport(undefined, {}).settings as any).attribution).toEqual(OFF);
  });
});
