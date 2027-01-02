import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { closeBrowser, findChrome } from '../browser/browser.js';
import browseCommand, { disconnectSession, parseBatchCommandLine } from '../cli/commands.js';
import { session } from '../cli/session.js';

function hasLocalChrome(): boolean {
  try {
    findChrome();
    return true;
  } catch {
    return false;
  }
}

describe('parseBatchCommandLine — eval expressions inside a batch command string', () => {
  it('does not strip string-literal quotes from a raw JS expression passed to eval', () => {
    // Regression: tokenizeBatchCommand's shell-style quote-stripping (correct for
    // space-separated args like `fill @e1 "some value"`) previously ran on eval's
    // expression too, silently deleting the expression's OWN string-literal quotes
    // and turning `document.querySelector('a')` into `document.querySelector(a)` —
    // a reference to an undefined identifier instead of a string literal.
    const input = "eval document.querySelector('meta[name=mm-token]').content";
    const { subName, subArgs } = parseBatchCommandLine(input);
    expect(subName).toBe('eval');
    expect(subArgs).toEqual(["document.querySelector('meta[name=mm-token]').content"]);
  });

  it('preserves double-quoted string literals in the expression too', () => {
    const input = 'eval document.querySelector("body").tagName';
    const { subName, subArgs } = parseBatchCommandLine(input);
    expect(subName).toBe('eval');
    expect(subArgs).toEqual(['document.querySelector("body").tagName']);
  });

  it('preserves an expression with multiple quoted segments and internal spaces', () => {
    const input = "eval [...document.querySelectorAll('li')].map(x => x.textContent.trim())";
    const { subName, subArgs } = parseBatchCommandLine(input);
    expect(subName).toBe('eval');
    expect(subArgs).toEqual([
      "[...document.querySelectorAll('li')].map(x => x.textContent.trim())",
    ]);
  });

  it('still recognizes --json and --max-output flags placed before the expression', () => {
    const input = "eval --json --max-output 100 document.querySelector('a').href";
    const { subName, subArgs, flags } = parseBatchCommandLine(input);
    expect(subName).toBe('eval');
    expect(flags).toMatchObject({ json: true, 'max-output': 100 });
    expect(subArgs).toEqual(["document.querySelector('a').href"]);
  });

  it('leaves non-eval commands tokenized exactly as before (no behavior change)', () => {
    const input = 'fill @e1 "some value with spaces"';
    const { subName, subArgs } = parseBatchCommandLine(input);
    expect(subName).toBe('fill');
    expect(subArgs).toEqual(['@e1', 'some value with spaces']);
  });

  it('leaves a simple multi-token command tokenized exactly as before', () => {
    const input = 'open https://example.com --port 9333';
    const { subName, subArgs } = parseBatchCommandLine(input);
    expect(subName).toBe('open');
    expect(subArgs).toEqual(['https://example.com', '--port', '9333']);
  });
});

// reason: needs an installed Chrome; CI runs it where one is present.
describe.skipIf(!hasLocalChrome())('batch subcommand flag passthrough', () => {
  it('passes --force through in batch "click @e1 --force" on a covered target', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'monobrowse-batch-force-'));
    const prevCwd = process.cwd();
    const batchCmd = browseCommand.subcommands?.find((s) => s.name === 'batch');
    expect(batchCmd?.action).toBeDefined();

    const html =
      '<!doctype html><title>INIT</title>' +
      '<button id="b" onclick="document.title=\'CLICKED\'">Target</button>' +
      '<div id="overlay" style="position:fixed;inset:0;z-index:99;background:rgba(0,0,0,0.4)"></div>';
    const url = `data:text/html,${encodeURIComponent(html)}`;

    process.chdir(cwd);
    try {
      const blocked = await batchCmd!.action!({
        args: [`open ${url} --headless`, 'snapshot -i', 'click @e1'],
        flags: { _: [] },
        cwd,
        interactive: false,
      });
      expect(blocked?.success).toBe(false);
      const blockedResults = (blocked?.data as { results: Array<{ error?: string }> }).results;
      expect(blockedResults[2]?.error).toMatch(/covered by div#overlay/);

      const forced = await batchCmd!.action!({
        args: ['click @e1 --force', 'close'],
        flags: { _: [] },
        cwd,
        interactive: false,
      });
      expect(forced?.success).toBe(true);
    } finally {
      await browseCommand.subcommands
        ?.find((s) => s.name === 'close')
        ?.action?.({ args: [], flags: { _: [] }, cwd, interactive: false })
        .catch(() => undefined);
      if (session.port) {
        await closeBrowser(session.client, session.port).catch(() => undefined);
      }
      disconnectSession();
      process.chdir(prevCwd);
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 20_000);
});
