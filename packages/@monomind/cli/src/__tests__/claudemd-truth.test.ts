// i-041/i-117 — make the generated CLAUDE.md/CAPABILITIES.md tell the
// truth: `--wizard` is not a flag, the hook/worker counts were hardcoded and
// wrong in opposite directions (29/8 vs real 28/9), "(unavailable in this
// install)" was always shown (a require.resolve bug, not real unavailability),
// dead MONOMIND_* env vars were advertised, `hooks session-start` is
// deprecated, and `@latest` costs a registry round-trip on every invocation.
// Run over all six ClaudeMdTemplate variants plus writeCapabilitiesDoc output.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { hooksCommand } from '../commands/hooks.js';
import { generateClaudeMd } from '../init/claudemd-generator.js';
import { generateMCPJson } from '../init/mcp-generator.js';
import { _isOptionalPackageResolvable } from '../init/shared.js';
import {
  type ClaudeMdTemplate,
  DEFAULT_INIT_OPTIONS,
  detectPlatform,
  type InitResult,
} from '../init/types.js';
import { writeCapabilitiesDoc } from '../init/write-capabilities.js';
import { mcpAddHint } from '../platform-adapters/renderers/mcp.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..');

const TEMPLATES: ClaudeMdTemplate[] = [
  'minimal',
  'standard',
  'full',
  'security',
  'performance',
  'solo',
];

function freshResult(): InitResult {
  return {
    success: true,
    platform: detectPlatform(),
    created: { directories: [], files: [] },
    updated: [],
    skipped: [],
    removed: [],
    errors: [],
    summary: { skillsCount: 0, commandsCount: 0, agentsCount: 0, hooksEnabled: 0 },
  };
}

async function generatedCapabilities(): Promise<string> {
  const tmp = mkdtempSync(join(tmpdir(), 'monomind-claudemd-truth-'));
  try {
    const targetDir = join(tmp, 'project');
    mkdirSync(join(targetDir, '.monomind'), { recursive: true });
    await writeCapabilitiesDoc(targetDir, { ...DEFAULT_INIT_OPTIONS, targetDir }, freshResult());
    return readFileSync(join(targetDir, '.monomind', 'CAPABILITIES.md'), 'utf-8');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe('claudemd-truth (i-041/i-117)', () => {
  describe('§1 — --wizard is not a flag', () => {
    it.each(TEMPLATES)('%s: no generated doc tells the user to run `init --wizard`', (tmpl) => {
      const generated = generateClaudeMd(
        { ...DEFAULT_INIT_OPTIONS, targetDir: process.cwd() },
        tmpl,
      );
      expect(generated).not.toMatch(/init --wizard/);
    });

    it('CAPABILITIES.md does not tell the user to run `init --wizard`', async () => {
      expect(await generatedCapabilities()).not.toMatch(/init --wizard/);
    });
  });

  describe('§2 — CLI-commands counts are derived, not hardcoded', () => {
    // hooksCommand.subcommands is a real array literal in commands/hooks.ts —
    // typed optional on Command generally, but known non-null here. Narrowed
    // once so the mutation test below can push/pop it directly.
    const hooksSubcommands = hooksCommand.subcommands;
    if (!hooksSubcommands) throw new Error('hooksCommand.subcommands must be defined');

    it('write-capabilities.ts derives every row in its wider Core Commands table', async () => {
      const generated = await generatedCapabilities();
      // Every row that was hardcoded pre-fix must equal its Command's live length.
      expect(generated).toContain(`\`hooks\` | ${hooksSubcommands.length}`);
      expect(generated).not.toMatch(/\| `init` \| 5 \|/); // real is 6 — proves it isn't just re-hardcoded at a different number
      expect(generated).not.toMatch(/\| `agent` \| 7 \|/); // real is 10
      expect(generated).not.toMatch(/\| `mcp` \| 9 \|/); // real is 11
    });

    // dev-lead follow-up round: reviewer found the SAME defect one section
    // down — the "Advanced Commands" table (security/performance/providers/
    // guidance/doctor/completions) was still hardcoded. Four of five
    // happened to be right (6/4/4/1) and `doctor` had drifted (table said 1,
    // real is 0 — doctor is a flat, flags-only command with no
    // `subcommands` array at all). Imports each Command object directly as
    // ground truth, same discipline as the worker-names test above.
    it('the Advanced Commands table is derived too, including the zero-subcommand doctor row', async () => {
      const { securityCommand } = await import('../commands/security.js');
      const { performanceCommand } = await import('../commands/performance.js');
      const { providersCommand } = await import('../commands/providers.js');
      const { guidanceCommand } = await import('../commands/guidance.js');
      const { doctorCommand } = await import('../commands/doctor.js');
      const { completionsCommand } = await import('../commands/completions.js');

      const generated = await generatedCapabilities();
      const advanced = [
        ['security', securityCommand],
        ['performance', performanceCommand],
        ['providers', providersCommand],
        ['guidance', guidanceCommand],
        ['doctor', doctorCommand],
        ['completions', completionsCommand],
      ] as const;

      for (const [name, command] of advanced) {
        const count = command.subcommands?.length ?? 0;
        expect(generated, `${name} should render its live subcommand count`).toContain(
          `\`${name}\` | ${count}`,
        );
      }
      // The specific drift the reviewer found: doctor is a real 0, not the
      // hardcoded 1 — and rendering a bare "0" without context reads as an
      // oddity, so the row must still say WHY it's zero.
      expect(doctorCommand.subcommands).toBeUndefined();
      expect(generated).toContain('`doctor` | 0 | Health diagnostics — flat command, flags only');
    });
  });

  describe('§2 — worker count is a derived build-time constant', () => {
    it('generate-doc-counts.mjs --check exits 0 (generated-counts.ts is not stale)', () => {
      expect(() =>
        execFileSync(
          process.execPath,
          [join(REPO_ROOT, 'scripts', 'generate-doc-counts.mjs'), '--check'],
          { cwd: REPO_ROOT, stdio: 'pipe' },
        ),
      ).not.toThrow();
    });

    it('CAPABILITIES.md: same names-match check as the CLAUDE.md table', async () => {
      const { WORKER_CONFIGS } = await import('@monoes/hooks');
      const groundTruthNames = new Set(Object.keys(WORKER_CONFIGS));

      const generated = await generatedCapabilities();
      // Anchor on the actual heading, not the ToC entry a few lines above it
      // (which also contains the substring "Background Workers"), and stop
      // at the next `---` section break so a later, unrelated table (Vote
      // Strategies' `majority`/`supermajority`/...) isn't swept in too.
      const sectionStart = generated.indexOf('Background Workers (@monoes/hooks');
      const sectionEnd = generated.indexOf('\n---', sectionStart);
      const workerSection = generated.slice(
        sectionStart,
        sectionEnd === -1 ? undefined : sectionEnd,
      );
      const renderedNames = [...workerSection.matchAll(/^\| `([a-z]+)` \|/gm)].map((m) => m[1]);
      expect(renderedNames.length).toBeGreaterThan(0);

      for (const name of renderedNames) {
        expect(groundTruthNames.has(name), `"${name}" is not a real WORKER_CONFIGS key`).toBe(true);
      }
      for (const name of groundTruthNames) {
        expect(renderedNames, `WORKER_CONFIGS key "${name}" is missing from the table`).toContain(
          name,
        );
      }
    });
  });

  describe('§3 — optional-package availability reflects reality, not a require.resolve bug', () => {
    it('a genuinely installed package (@monoes/hooks) resolves true — the require.resolve bug is fixed', () => {
      // Pre-fix this returned false for @monoes/hooks even when installed,
      // because its package.json exports gate the root entry behind an
      // `import` condition only, which `require.resolve` cannot satisfy.
      expect(_isOptionalPackageResolvable('@monoes/hooks')).toBe(true);
    });

    it('the inverse case still works: an unresolvable name is still reported unresolvable', () => {
      // Proves the fix didn't just delete the unavailable-note mechanism —
      // a package that truly is not installed is still detected as such.
      expect(_isOptionalPackageResolvable('this-package-genuinely-does-not-exist-i041')).toBe(
        false,
      );
    });

    it('CAPABILITIES.md: with @monoes/hooks genuinely installed, no "unavailable in this install"', async () => {
      expect(await generatedCapabilities()).not.toMatch(/unavailable in this install/);
    });
  });

  // i-035 reviewer MAJOR 4: plan §4 scoped the dead-var removal to
  // claudemd-generator.ts and mcp-generator.ts only — opencode-generator.ts,
  // kimi-generator.ts and codex-generator.ts still write the same five dead
  // vars into their own generated configs (tracked as a follow-up; see
  // codex-generator.test.ts:51, which asserts MONOMIND_MAX_AGENTS is present
  // and needs re-pointing when that follow-up lands). This describe's name
  // says exactly that, not a repo-wide claim the suite below doesn't check.
  describe('§4 — no dead MONOMIND_* env var in the generated CLAUDE.md or the generated .mcp.json', () => {
    function readersOf(varName: string): boolean {
      try {
        // i-035 reviewer MAJOR 3: this used to compute the filtered/excluded
        // result and throw it away, `return true`-ing on any grep exit 0 —
        // including a hit that exists ONLY in packages/**/dist/ (stale build
        // output) or ONLY in a test file, exactly the two cases these
        // filters exist to rule out. Use the filtered result.
        const hits = execFileSync(
          'grep',
          [
            '-rl',
            `process\\.env\\.${varName}\\b`,
            '--include=*.ts',
            '--include=*.mjs',
            '--include=*.cjs',
            'packages/',
          ],
          { cwd: REPO_ROOT, stdio: 'pipe' },
        )
          .toString()
          .split('\n')
          .filter(Boolean)
          .filter(
            (f) => !f.includes('/dist/') && !f.includes('__tests__') && !f.includes('.test.'),
          );
        return hits.length > 0;
      } catch {
        return false;
      }
    }

    it.each(TEMPLATES)('%s: names no MONOMIND_* env var without a reader', (tmpl) => {
      const generated = generateClaudeMd(
        { ...DEFAULT_INIT_OPTIONS, targetDir: process.cwd() },
        tmpl,
      );
      for (const name of new Set(generated.match(/MONOMIND_[A-Z0-9_]+/g) ?? [])) {
        expect(readersOf(name), `${name} should have a process.env reader`).toBe(true);
      }
    });

    it('every MONOMIND_* var written into the generated .mcp.json has a real process.env reader', () => {
      const json = generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: process.cwd() });
      const names = [...new Set(json.match(/MONOMIND_[A-Z0-9_]+/g) ?? [])];
      // Explicit, not accidental: all five MONOMIND_* vars this file used to
      // write were dead (no reader anywhere), so the correct current state
      // is zero survivors — an empty loop below is the desired outcome, not
      // a vacuous-pass risk. The `not.toContain` pins below already name
      // exactly which ones must be gone.
      expect(names).toEqual([]);
      for (const name of names) {
        expect(readersOf(name), `${name} should have a process.env reader`).toBe(true);
      }
      // Pin the specific dead vars this item removed — proves they're gone,
      // not merely renamed.
      expect(json).not.toContain('MONOMIND_MODE');
      expect(json).not.toContain('MONOMIND_TOPOLOGY');
      expect(json).not.toContain('MONOMIND_MAX_AGENTS');
      expect(json).not.toContain('MONOMIND_MEMORY_BACKEND');
    });
  });

  describe('§5 — @latest stripped from prose (registry round-trip on every invocation)', () => {
    it.each(TEMPLATES)('%s: no `npx monomind@latest` in generated CLAUDE.md', (tmpl) => {
      const generated = generateClaudeMd(
        { ...DEFAULT_INIT_OPTIONS, targetDir: process.cwd() },
        tmpl,
      );
      // The one `claude mcp add monomind -- …` line is exempt (#312): it has
      // to register the exact command `init` writes into .mcp.json, or the
      // doc and the config disagree. That command runs once per MCP server
      // start, not on every CLI invocation, which is what §5 is about — and
      // it now comes from mcpAddHint(), the single builder every hint site
      // shares, so it cannot drift from .mcp.json again.
      const prose = generated
        .split('\n')
        .filter((line) => line.trim() !== mcpAddHint())
        .join('\n');
      expect(prose).not.toMatch(/monomind@latest/);
    });

    it('no `npx monomind@latest` in generated CAPABILITIES.md', async () => {
      expect(await generatedCapabilities()).not.toMatch(/npx monomind@latest/);
    });
  });

  describe('§4 — no recommendation of the deprecated `hooks session-start`', () => {
    it.each(TEMPLATES)('%s: does not recommend `session-start`', (tmpl) => {
      const generated = generateClaudeMd(
        { ...DEFAULT_INIT_OPTIONS, targetDir: process.cwd() },
        tmpl,
      );
      expect(generated).not.toMatch(/`session-start`/);
    });
  });

  describe('§5 — no self-learning / training claims', () => {
    // Hooks log edits, outcomes and trajectories to local JSON pattern files;
    // no model is trained. `--store-results` and `--train-neural` are not
    // real flags, and the learningBridge confidence numbers were never read.
    it.each(TEMPLATES)('%s: no "self-learning", phantom flags or training claims', (tmpl) => {
      const generated = generateClaudeMd(
        { ...DEFAULT_INIT_OPTIONS, targetDir: process.cwd() },
        tmpl,
      );
      expect(generated).not.toMatch(/self-learning/i);
      expect(generated).not.toMatch(/Auto-Learning/);
      expect(generated).not.toContain('--store-results');
      expect(generated).not.toContain('--train-neural');
      expect(generated).not.toContain('Neural pattern learning was merged');
    });

    it('CAPABILITIES.md makes no self-learning or ReasoningBank claim', async () => {
      const generated = await generatedCapabilities();
      expect(generated).not.toMatch(/self-learning/i);
      expect(generated).not.toContain('ReasoningBank');
      expect(generated).not.toContain('Confidence evolves');
      expect(generated).toContain('No model is trained');
    });
  });
});
