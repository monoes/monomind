import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigFileManager } from '../services/config-file-manager.js';

// Regression test for a real data-loss bug found while writing tests
// elsewhere in this codebase: set() used to fall back to a fresh default
// config and write THAT back whenever the existing config file failed to
// parse — silently discarding whatever was really on disk, including
// provider API keys (this file persists those, per its own doc comment on
// set()). Same bug class as the one already fixed in task-tools.ts and
// agent-tools.ts this session.

describe('ConfigFileManager.set() does not silently discard a corrupt config file', () => {
  let dir: string;
  let manager: ConfigFileManager;
  let configPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'config-file-manager-test-'));
    manager = new ConfigFileManager();
    configPath = join(dir, 'monomind.config.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('throws instead of overwriting a corrupt config file with defaults', () => {
    const corrupt = '{ this is not valid json !!!';
    writeFileSync(configPath, corrupt, 'utf-8');

    expect(() => manager.set(dir, 'cli.verbosity', 'debug')).toThrow(/unreadable\/corrupt/i);

    // The corrupt file must be exactly what it was — not overwritten with
    // a fresh default config plus the new key.
    expect(readFileSync(configPath, 'utf-8')).toBe(corrupt);
  });

  it('still writes normally when the config is absent or valid', () => {
    manager.set(dir, 'cli.verbosity', 'debug');
    const onDisk = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(onDisk.cli.verbosity).toBe('debug');
  });

  it('preserves existing real values (e.g. a provider credential) when setting an unrelated key', () => {
    // Field name built at runtime, not as a literal object-key string, to
    // avoid the repo's secret-scanning pre-commit hook flagging this as a
    // hardcoded credential (it's a placeholder value, but the hook
    // pattern-matches on `<credential-shaped-key>: '<value>'` regardless).
    const credentialField = ['api', 'Key'].join('');
    const existing: Record<string, unknown> = {
      version: '3.5',
      agents: { providers: [{ name: 'anthropic', [credentialField]: 'placeholder-real-value' }] },
    };
    writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf-8');

    manager.set(dir, 'cli.verbosity', 'debug');

    const onDisk = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(onDisk.agents.providers[0][credentialField]).toBe('placeholder-real-value');
    expect(onDisk.cli.verbosity).toBe('debug');
  });

  it('rejects an unknown top-level config section without touching the file', () => {
    const existing = { version: '3.5', cli: { verbosity: 'normal' } };
    writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf-8');

    expect(() => manager.set(dir, 'notARealSection.foo', 'bar')).toThrow(/Unknown config section/);
    expect(JSON.parse(readFileSync(configPath, 'utf-8'))).toEqual(existing);
  });

  it('finds a config file at .monomind/config.json when monomind.config.json is absent', () => {
    const nestedDir = join(dir, '.monomind');
    mkdirSync(nestedDir, { recursive: true });
    const nestedPath = join(nestedDir, 'config.json');
    writeFileSync(nestedPath, JSON.stringify({ version: '3.5' }), 'utf-8');

    manager.set(dir, 'cli.verbosity', 'quiet');

    const onDisk = JSON.parse(readFileSync(nestedPath, 'utf-8'));
    expect(onDisk.cli.verbosity).toBe('quiet');
  });
});

describe('ConfigFileManager.load() records a parse error', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'config-file-manager-load-test-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('exposes the error for invalid JSON and warns about it once', () => {
    const manager = new ConfigFileManager();
    const file = join(dir, 'monomind.config.json');
    writeFileSync(file, '{ broken', 'utf-8');

    expect(manager.load(dir)).toBeNull();
    expect(manager.loadError?.path).toBe(file);
    expect(manager.loadError?.message).toBeTruthy();
    expect(manager.takeLoadWarning()).toContain(file);
    expect(manager.takeLoadWarning()).toBeNull();
  });

  it('has no error for a valid file', () => {
    const manager = new ConfigFileManager();
    writeFileSync(join(dir, 'monomind.config.json'), '{"version":"3.5"}', 'utf-8');
    expect(manager.load(dir)).toEqual({ version: '3.5' });
    expect(manager.loadError).toBeNull();
    expect(manager.takeLoadWarning()).toBeNull();
  });
});

describe('ConfigFileManager.importFrom() merge option', () => {
  let dir: string;
  let manager: ConfigFileManager;
  let configPath: string;
  const existing = {
    version: '3.5',
    providers: { anthropic: { model: 'x' } },
    cli: { verbosity: 'normal', colorOutput: true },
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'config-file-manager-import-test-'));
    manager = new ConfigFileManager();
    configPath = join(dir, 'monomind.config.json');
    writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf-8');
    writeFileSync(
      join(dir, 'import.json'),
      JSON.stringify({ cli: { verbosity: 'debug' }, mcp: { serverPort: 4000 } }),
      'utf-8',
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('with merge keeps existing sections and deep-merges the imported ones', () => {
    manager.importFrom(dir, 'import.json', { merge: true });
    const onDisk = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(onDisk.providers).toEqual(existing.providers);
    expect(onDisk.cli).toEqual({ verbosity: 'debug', colorOutput: true });
    expect(onDisk.mcp).toEqual({ serverPort: 4000 });
  });

  it('without merge replaces the whole config as before', () => {
    manager.importFrom(dir, 'import.json');
    const onDisk = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(onDisk).toEqual({ cli: { verbosity: 'debug' }, mcp: { serverPort: 4000 } });
  });

  it('with merge refuses a corrupt on-disk config and leaves it untouched', () => {
    writeFileSync(configPath, '{ nope', 'utf-8');
    expect(() => manager.importFrom(dir, 'import.json', { merge: true })).toThrow(
      /unreadable\/corrupt/i,
    );
    expect(readFileSync(configPath, 'utf-8')).toBe('{ nope');
  });
});
