/**
 * Contract test: every high-frequency tool that declares an `outputSchema`
 * (`monograph_brief`, `monograph_impact`, `knowledge_search`, `pick`) must
 * return `structuredContent` alongside text `content`, and `structuredContent`
 * must validate against the advertised JSON Schema so schemas never drift.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { handleMCPMessage } from '../mcp-stdio-handler.js';

vi.mock('../mcp-tools/monograph/semantic.js', () => ({
  getEmbedder: async () => null,
  semanticModelAvailable: async () => false,
  semanticEmbedder: async () => null,
  triggerBackgroundEmbed: () => false,
}));

interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  additionalProperties?: boolean;
  anyOf?: JsonSchema[];
}

/** Validate a runtime value against a subset of JSON Schema Draft 2020-12. */
function validateAgainstSchema(value: unknown, schema: JsonSchema, path = '$'): string[] {
  const errors: string[] = [];

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(
      `${path}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`,
    );
    return errors;
  }

  if (schema.anyOf && !schema.anyOf.some((s) => !validateAgainstSchema(value, s, path).length)) {
    errors.push(`${path}: matches no anyOf branch`);
  }

  if (!schema.type) {
    for (const req of schema.required ?? []) {
      if (!(req in (value as object))) errors.push(`${path}.${req}: missing required property`);
    }
  }

  if (schema.type) {
    if (schema.type === 'object') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        errors.push(
          `${path}: expected object, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`,
        );
        return errors;
      }
      const obj = value as Record<string, unknown>;
      for (const req of schema.required ?? []) {
        if (!(req in obj) || obj[req] === undefined) {
          errors.push(`${path}.${req}: missing required property`);
        }
      }
      if (schema.properties) {
        for (const [k, v] of Object.entries(obj)) {
          if (v === undefined) continue;
          const propSchema = schema.properties[k];
          if (propSchema) {
            errors.push(...validateAgainstSchema(v, propSchema, `${path}.${k}`));
          } else if (schema.additionalProperties === false) {
            errors.push(`${path}.${k}: unexpected additional property`);
          }
        }
      }
    } else if (schema.type === 'array') {
      if (!Array.isArray(value)) {
        errors.push(`${path}: expected array, got ${typeof value}`);
        return errors;
      }
      if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          errors.push(...validateAgainstSchema(value[i], schema.items, `${path}[${i}]`));
        }
      }
    } else if (schema.type === 'string') {
      if (typeof value !== 'string') errors.push(`${path}: expected string, got ${typeof value}`);
    } else if (schema.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`${path}: expected finite number, got ${typeof value}`);
      }
    } else if (schema.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        errors.push(`${path}: expected integer, got ${typeof value}`);
      }
    } else if (schema.type === 'boolean') {
      if (typeof value !== 'boolean') errors.push(`${path}: expected boolean, got ${typeof value}`);
    }
  }

  return errors;
}

const SCHEMA_TOOLS = ['monograph_brief', 'monograph_impact', 'knowledge_search', 'pick'] as const;

let root: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mcp-output-schema-'));
  const files: Record<string, string> = {
    'src/invoice.ts':
      '/** Charge the invoice of a customer. */\n' +
      'export function chargeInvoice(customer: string, amount: number): string {\n' +
      '  return `${customer}:${amount}`;\n' +
      '}\n',
    'src/checkout.ts':
      "import { chargeInvoice } from './invoice.js';\n" +
      "export function checkout(): string {\n  return chargeInvoice('a', 1);\n}\n",
    'tests/invoice.test.ts':
      "import { chargeInvoice } from '../src/invoice.js';\n" +
      "export function checkCharge(): string {\n  return chargeInvoice('b', 2);\n}\n",
    'docs/invoices.md': '# Invoices\n\n## Charging the invoice\n\nHow it is charged.\n',
    '.gitignore': '.monomind/\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');

  vi.stubEnv('MONOMIND_CWD', root);
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(root, { onProgress: () => {} });
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
});

async function listedTool(name: string): Promise<Record<string, unknown> | undefined> {
  const res = await handleMCPMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 's', {
    onInitialize: () => {},
  });
  const tools = (res?.result as { tools: Array<Record<string, unknown>> }).tools;
  return tools.find((t) => t.name === name);
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<{
  content: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}> {
  const res = await handleMCPMessage(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
    's',
    { onInitialize: () => {} },
  );
  expect(res?.error, `${name} JSON-RPC error`).toBeUndefined();
  return res?.result as {
    content: Array<{ type: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
}

describe('MCP outputSchema & structuredContent contract', () => {
  it('advertises outputSchema on tools/list for monograph_brief, monograph_impact, knowledge_search, and pick', async () => {
    for (const name of SCHEMA_TOOLS) {
      const tool = await listedTool(name);
      expect(tool, `${name} listed`).toBeDefined();
      expect(tool?.outputSchema, `${name} outputSchema`).toMatchObject({
        type: 'object',
        properties: expect.any(Object),
      });
    }
  });

  it('validates monograph_brief structuredContent against its outputSchema', async () => {
    const schema = (await listedTool('monograph_brief'))?.outputSchema as JsonSchema;
    const result = await callTool('monograph_brief', { task: 'charge the invoice of a customer' });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]?.text?.length).toBeGreaterThan(0);
    expect(result.structuredContent).toBeDefined();
    expect(validateAgainstSchema(result.structuredContent, schema)).toEqual([]);
  });

  it('validates monograph_impact structuredContent against its outputSchema', async () => {
    const schema = (await listedTool('monograph_impact'))?.outputSchema as JsonSchema;
    const result = await callTool('monograph_impact', { name: 'chargeInvoice' });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]?.text?.length).toBeGreaterThan(0);
    expect(result.structuredContent).toBeDefined();
    expect(validateAgainstSchema(result.structuredContent, schema)).toEqual([]);
  });

  it.each([
    ['an unknown symbol', 'monograph_impact', { name: 'noSuchSymbolAnywhere' }],
    ['a blank task', 'monograph_brief', { task: '   ' }],
  ])('keeps the contract for %s', async (_label, name, args) => {
    const schema = (await listedTool(name))?.outputSchema as JsonSchema;
    const result = await callTool(name, args);
    // A tool with an outputSchema must send structuredContent unless isError.
    if (result.isError) return;
    expect(result.structuredContent).toBeDefined();
    expect(validateAgainstSchema(result.structuredContent, schema)).toEqual([]);
  });

  it('validates knowledge_search structuredContent against its outputSchema', async () => {
    const schema = (await listedTool('knowledge_search'))?.outputSchema as JsonSchema;
    const result = await callTool('knowledge_search', { query: 'invoice charging policy' });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]?.text?.length).toBeGreaterThan(0);
    expect(result.structuredContent).toBeDefined();
    expect(validateAgainstSchema(result.structuredContent, schema)).toEqual([]);
  });

  it('validates pick structuredContent against its outputSchema', async () => {
    const schema = (await listedTool('pick'))?.outputSchema as JsonSchema;
    const result = await callTool('pick', { task: 'review security of authentication handler' });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]?.text?.length).toBeGreaterThan(0);
    expect(result.structuredContent).toBeDefined();
    expect(validateAgainstSchema(result.structuredContent, schema)).toEqual([]);
  });
});
