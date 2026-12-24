import { afterEach, describe, expect, it, vi } from 'vitest';
import { callMCPTool, getAllMCPTools, getToolMetadata, listMCPTools } from '../mcp-client.js';
import { categoryFromToolName } from '../mcp-client-registry.js';
import {
  DEPRECATED_MCP_EXEMPT,
  DEPRECATED_MCP_FAMILIES,
  getMcpDeprecation,
  isDeprecatedMcpTool,
  resetDeprecatedMcpWarnings,
} from '../mcp-deprecations.js';

describe('MCP tool deprecation notices (strip item 6)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetDeprecatedMcpWarnings();
  });

  it('marks every tool in the 8 deprecated families with a Deprecated: description, except quality_detect_secrets', async () => {
    const all = await getAllMCPTools();
    const families = new Set(Object.keys(DEPRECATED_MCP_FAMILIES));
    let deprecatedCount = 0;

    for (const tool of all) {
      const fam = categoryFromToolName(tool.name);
      if (DEPRECATED_MCP_EXEMPT.has(tool.name)) {
        expect(isDeprecatedMcpTool(tool.name)).toBe(false);
        expect(tool.description).not.toMatch(/^Deprecated:/);
        continue;
      }
      if (families.has(fam)) {
        deprecatedCount++;
        expect(isDeprecatedMcpTool(tool.name), tool.name).toBe(true);
        const notice = getMcpDeprecation(tool.name)!;
        expect(tool.description, tool.name).toMatch(/^Deprecated: /);
        expect(tool.description, tool.name).toContain(notice.replacement);
      } else {
        expect(isDeprecatedMcpTool(tool.name), tool.name).toBe(false);
        expect(tool.description, tool.name).not.toMatch(/^Deprecated:/);
      }
    }

    // 12 claims + 28 browser + 5 terminal + 5 guidance + 6 config + 1 quality + 5 github + 6 performance = 68
    expect(deprecatedCount).toBe(68);
  });

  it('does not deprecate quality_detect_secrets (security-related)', async () => {
    const meta = await getToolMetadata('quality_detect_secrets');
    expect(meta).toBeDefined();
    expect(meta?.description).not.toMatch(/Deprecated:/i);
    expect(isDeprecatedMcpTool('quality_detect_secrets')).toBe(false);
  });

  it('keeps default tools/list free of deprecated tools and under the 12,000-byte budget', async () => {
    const tools = await listMCPTools();
    expect(tools.every((t) => !isDeprecatedMcpTool(t.name))).toBe(true);
    const payload = JSON.stringify({
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    });
    expect(Buffer.byteLength(payload)).toBeLessThan(12_000);
  });

  it('emits a one-line warning to stderr once per deprecated tool call and does not write to stdout', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const r1 = await callMCPTool('guidance_capabilities', {});
    const r2 = await callMCPTool('guidance_capabilities', {});
    expect(r1).toBeDefined();
    expect(r2).toBeDefined();

    const deprecationCalls = errSpy.mock.calls.filter((args) =>
      String(args[0] ?? '').includes("MCP tool 'guidance_capabilities' is deprecated"),
    );
    expect(deprecationCalls).toHaveLength(1);
    expect(String(deprecationCalls[0][0])).toContain('use pick and monomind_tool_search instead');
    expect(logSpy).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('does not emit a deprecation warning when calling quality_detect_secrets', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await callMCPTool('quality_detect_secrets', { targetPath: 'nonexistent-path-for-test' }).catch(
      () => {},
    );
    const deprecationCalls = errSpy.mock.calls.filter((args) =>
      String(args[0] ?? '').includes('is deprecated'),
    );
    expect(deprecationCalls).toHaveLength(0);
  });
});
