/**
 * `init upgrade` moves every version monomind generated into a project, not
 * only the `.mcp.json` one, and never empties or drops an AGENTS.md block.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VERSION } from '../index.js';
import { generateCodexAgentsMd, generateCodexConfig } from '../init/codex-generator.js';
import {
  generatePostCommitHook,
  generatePostCommitHookBefore235,
} from '../init/helpers-core-scripts.js';
import { recordManifestHashes, recordMcpUserPin } from '../init/init-manifest.js';
import { DEFAULT_INIT_OPTIONS } from '../init/types.js';
import { executeUpgrade } from '../init/upgrade.js';
import { mcpServerEntry } from '../platform-adapters/renderers/mcp.js';

const OLD = '0.0.1';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
let dir: string;
const put = (rel: string, text: string) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const get = (rel: string) => readFileSync(join(dir, rel), 'utf8');
const codex = (pin: string) =>
  `# mine\n${generateCodexConfig({ ...DEFAULT_INIT_OPTIONS, mcp: { ...DEFAULT_INIT_OPTIONS.mcp, pin } })}`;
const json = (pin: string) =>
  JSON.stringify({ mcpServers: { monomind: mcpServerEntry('kimi', {}, 'linux', pin) } }, null, 2);
const block = (body: string) =>
  `<!-- monomind-block:agents-md:codex -->\n${body}\n<!-- /monomind-block:agents-md:codex -->\n`;
const short = (pin: string) =>
  `<!-- monomind:start instructions:codex -->\n# Monomind\n\nrun \`npx -y --package=@monoes/monomindcli@${pin} monomind doctor\`\n<!-- monomind:end instructions:codex -->\n`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-upgrade-pins-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('generated versions follow the CLI on init upgrade', () => {
  it('moves the Codex and Kimi server pins, touching nothing else', async () => {
    put('.codex/config.toml', codex(OLD));
    put('.kimi-code/mcp.json', json(OLD));
    const result = await executeUpgrade(dir);
    expect(get('.codex/config.toml')).toBe(codex(OLD).replaceAll(OLD, VERSION));
    expect(get('.kimi-code/mcp.json')).toBe(json(OLD).replaceAll(OLD, VERSION));
    expect(result.updated.join('\n')).toContain('.codex/config.toml');
  });

  it('leaves a custom command, a newer pin and a pin the user chose', async () => {
    const custom = `[mcp_servers.monomind]\nargs = ["-y", "--package=@monoes/monomindcli@${OLD}", "monomind", "mcp", "start", "--read-only"]\n`;
    put('.codex/config.toml', custom);
    put('.kimi-code/mcp.json', json('999.0.0'));
    await executeUpgrade(dir);
    expect(get('.codex/config.toml')).toBe(custom);
    expect(get('.kimi-code/mcp.json')).toBe(json('999.0.0'));
    recordMcpUserPin(dir, OLD);
    put('.kimi-code/mcp.json', json(OLD));
    await executeUpgrade(dir);
    expect(get('.kimi-code/mcp.json')).toBe(json(OLD));
  });

  it('moves an untouched post-commit helper and keeps an edited one', async () => {
    put('.claude/helpers/post-commit', generatePostCommitHook(OLD));
    put('.gemini/helpers/post-commit', `${generatePostCommitHook(OLD)}echo mine\n`);
    await executeUpgrade(dir);
    expect(get('.claude/helpers/post-commit')).toBe(generatePostCommitHook());
    expect(get('.gemini/helpers/post-commit')).toBe(`${generatePostCommitHook(OLD)}echo mine\n`);
  });

  it('moves the untouched post-commit helper of a release before 2.35.0', async () => {
    put('.claude/helpers/post-commit', generatePostCommitHookBefore235(OLD));
    await executeUpgrade(dir);
    expect(get('.claude/helpers/post-commit')).toBe(generatePostCommitHook());
  });

  it('refreshes the short instructions block in AGENTS.md', async () => {
    put('AGENTS.md', `# Mine\n\n${short(OLD)}\ntail\n`);
    await executeUpgrade(dir);
    const text = get('AGENTS.md');
    expect(text).toContain(`@monoes/monomindcli@${VERSION}`);
    expect(text).not.toContain(OLD);
    expect(text.startsWith('# Mine\n')).toBe(true);
    expect(text.endsWith('\ntail\n')).toBe(true);
  });
});

describe('the legacy Codex block in AGENTS.md', () => {
  const record = (body: string) =>
    recordManifestHashes(dir, 'blocks', { 'AGENTS.md#agents-md:codex': sha256(body) });

  it('is replaced without a warning when unedited', async () => {
    const body = generateCodexAgentsMd(OLD).trimEnd();
    put('AGENTS.md', `${block(body)}\n## House rules\n`);
    record(body);
    const result = await executeUpgrade(dir);
    expect(get('AGENTS.md')).not.toContain('agents-md:codex');
    expect(get('AGENTS.md')).toContain('## House rules');
    expect((result.warnings ?? []).join('\n')).not.toContain('AGENTS.md');
  });

  it('keeps text the user added inside it', async () => {
    const body = generateCodexAgentsMd(OLD).trimEnd();
    record(body);
    const edited = body.replace('## Security\n', '## Security\n\n- MY OWN RULE\n');
    put('AGENTS.md', block(edited));
    const result = await executeUpgrade(dir);
    expect(get('AGENTS.md')).toContain('- MY OWN RULE');
    expect((result.warnings ?? []).join('\n')).toContain('was edited');
  });

  it('is removed when an earlier upgrade left it empty', async () => {
    record('something else');
    put('AGENTS.md', `${block('').replace('\n\n', '\n')}\n## House rules\n`);
    const result = await executeUpgrade(dir);
    expect(get('AGENTS.md')).not.toContain('agents-md:codex');
    expect((result.warnings ?? []).join('\n')).not.toContain('AGENTS.md');
  });
});
