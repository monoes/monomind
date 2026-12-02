/**
 * monograph_brief's signatures and token budget (#890), on a real index.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MCPTool } from '../mcp-tools/types.js';

vi.mock('../mcp-tools/monograph/semantic.js', () => ({
  getEmbedder: async () => null,
  semanticModelAvailable: async () => false,
  semanticEmbedder: async () => null,
  triggerBackgroundEmbed: () => false,
}));

const FILES: Record<string, string> = {
  'src/invoice.ts':
    '/** Charge the invoice of a customer. */\n' +
    'export function chargeInvoice(\n  customer: string,\n  amount: number,\n): string {\n' +
    '  return `${customer}:${amount}`;\n}\n',
  'src/refund.ts':
    '/** Refund the invoice of a customer. */\n' +
    'export function refundInvoice(customer: string): string {\n  return customer;\n}\n',
  'src/checkout.ts':
    "import { chargeInvoice } from './invoice.js';\n" +
    "export function checkout(): string {\n  return chargeInvoice('a', 1);\n}\n",
  'tests/invoice.test.ts':
    "import { chargeInvoice } from '../src/invoice.js';\n" +
    "export function checkCharge(): string {\n  return chargeInvoice('b', 2);\n}\n",
  'docs/invoices.md': '# Invoices\n\n## Charging the invoice of a customer\n\nHow it is charged.\n',
};

const TASK = 'charge the invoice of a customer';

let root: string;
let brief: MCPTool;

const write = (file: string, content: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
};

const answer = async (input: Record<string, unknown> = {}): Promise<string> => {
  const result = (await brief.handler({ task: TASK, ...input }, undefined)) as {
    content: { text: string }[];
  };
  return result.content[0]!.text;
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-brief-budget-'));
  for (const [file, content] of Object.entries(FILES)) write(file, content);
  // Committed, so the index is fresh and answers carry no notice of their own.
  write('.gitignore', '.monomind/\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  vi.stubEnv('MONOMIND_CWD', root);
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(root, { onProgress: () => {} });
  const { allMonographTools } = await import('../mcp-tools/monograph/index.js');
  brief = allMonographTools.find((t) => t.name === 'monograph_brief')!;
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('monograph_brief signatures', () => {
  it('shows each entry point as it is declared, up to its body', async () => {
    const text = await answer();
    expect(text).toContain(
      '      export function chargeInvoice(customer: string, amount: number): string\n',
    );
    expect(text).toContain('      export function refundInvoice(customer: string): string\n');
  });
});

describe('monograph_brief tokenBudget', () => {
  it('answers in full without one, or with one that is large enough', async () => {
    const full = await answer();
    expect(full).toContain('Docs (');
    expect(full).toContain('Blast radius of');
    expect(await answer({ tokenBudget: 5_000 })).toBe(full);
  });

  it.each([80, 100, 150])('stays within about %i tokens and says what it left out', async (n) => {
    const text = await answer({ tokenBudget: n });
    expect(text.length).toBeLessThanOrEqual(n * 4);
    expect(text).toContain('Entry points');
    expect(text).toContain(`left out to fit tokenBudget=${n}`);
  });

  it('keeps entry points and the blast radius before their details and the docs', async () => {
    const full = await answer();
    const text = await answer({ tokenBudget: Math.ceil(full.length / 4) - 40 });
    expect(text).toContain('chargeInvoice');
    expect(text).toContain('refundInvoice');
    expect(text).toContain('Blast radius of');
    expect(text.length).toBeLessThan(full.length);
  });

  it('keeps the best entry point however small the budget', async () => {
    const text = await answer({ tokenBudget: 1 });
    expect(text).toMatch(/\[Function\] \w+Invoice {2}src\//);
    expect(text).not.toContain('Docs (');
  });
});

describe('monograph_brief on a changed file', () => {
  it('quotes no signature from a file the index does not describe', async () => {
    write('src/refund.ts', '// rewritten\nexport const other = 1;\n');
    try {
      const text = await answer();
      expect(text).toContain('refundInvoice');
      expect(text).not.toContain('export function refundInvoice');
      expect(text).not.toContain('// rewritten');
      expect(text).toContain('changed since the build');
    } finally {
      write('src/refund.ts', FILES['src/refund.ts']!);
    }
  });
});
