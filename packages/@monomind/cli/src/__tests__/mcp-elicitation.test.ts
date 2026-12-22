/**
 * Capability-gated MCP Elicitation (Opportunity 10.1):
 * - Detects `capabilities.elicitation` during `initialize`
 * - Uses Form Mode (`elicitation/create`) for:
 *   1. answering pending org questions
 *   2. confirming destructive `knowledge_remove --purge`
 *   3. approving signed `org set` diffs
 * - Falls back to CLI instructions when the client does not advertise elicitation
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const callMCPToolMock = vi.fn(async (..._args: unknown[]) => ({
  content: [{ type: 'text', text: JSON.stringify({ success: true, purged: true }) }],
}));

vi.mock('../mcp-client.js', () => ({
  listMCPTools: async () => [],
  getToolMetadata: async (name: string) => ({
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
  }),
  hasTool: async (name: string) => name === 'knowledge_remove' || name === 'knowledge_search',
  isToolDisabled: () => false,
  callMCPTool: (...args: unknown[]) => callMCPToolMock(...args),
}));

import {
  clearSessionElicitation,
  elicitKnowledgeRemovePurge,
  elicitOrgSetDiffApproval,
  elicitPendingOrgQuestion,
  hasSessionElicitation,
  supportsElicitationForm,
} from '../mcp-elicitation.js';
import { handleMCPMessage } from '../mcp-stdio-handler.js';

describe('MCP Elicitation capability detection', () => {
  afterEach(() => {
    clearSessionElicitation('s-cap');
    clearSessionElicitation('s-nocap');
    clearSessionElicitation('s-urlonly');
  });

  it('recognizes form-capable elicitation capabilities', () => {
    expect(supportsElicitationForm({ elicitation: {} })).toBe(true);
    expect(supportsElicitationForm({ elicitation: { form: {} } })).toBe(true);
    expect(supportsElicitationForm({ elicitation: { form: {}, url: {} } })).toBe(true);
    expect(supportsElicitationForm({ elicitation: { form: false, url: {} } })).toBe(false);
    expect(supportsElicitationForm({})).toBe(false);
    expect(supportsElicitationForm(undefined)).toBe(false);
  });

  it('records client elicitation capability on initialize', async () => {
    await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: { elicitation: { form: {} } },
          clientInfo: { name: 'test-client' },
        },
      },
      's-cap',
      { onInitialize: () => {} },
    );
    expect(hasSessionElicitation('s-cap')).toBe(true);

    await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'legacy-client' },
        },
      },
      's-nocap',
      { onInitialize: () => {} },
    );
    expect(hasSessionElicitation('s-nocap')).toBe(false);
  });
});

describe('MCP Elicitation: knowledge_remove --purge via handleMCPMessage', () => {
  afterEach(() => {
    callMCPToolMock.mockClear();
    clearSessionElicitation('s-purge-ok');
    clearSessionElicitation('s-purge-deny');
    clearSessionElicitation('s-purge-fallback');
  });

  it('sends form-mode elicitation/create and proceeds when user confirms', async () => {
    const sid = 's-purge-ok';
    await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { capabilities: { elicitation: { form: {} } } },
      },
      sid,
      { onInitialize: () => {} },
    );

    const sent: Array<Record<string, unknown>> = [];
    const callPromise = handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'knowledge_remove', arguments: { path: 'notes.md', purge: true } },
      },
      sid,
      {
        sendRequest: (req) => {
          sent.push(req as unknown as Record<string, unknown>);
          // Simulate client replying asynchronously with form acceptance
          queueMicrotask(() => {
            void handleMCPMessage(
              {
                jsonrpc: '2.0',
                id: req.id,
                result: { action: 'accept', content: { confirm: true } },
              },
              sid,
            );
          });
        },
      },
    );

    const res = await callPromise;
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('elicitation/create');
    expect((sent[0].params as { mode: string }).mode).toBe('form');
    expect(callMCPToolMock).toHaveBeenCalledTimes(1);
    expect((res?.result as { isError?: boolean }).isError).not.toBe(true);
  });

  it('aborts knowledge_remove --purge when user declines elicitation', async () => {
    const sid = 's-purge-deny';
    await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { capabilities: { elicitation: {} } },
      },
      sid,
      { onInitialize: () => {} },
    );

    const res = await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'knowledge_remove', arguments: { path: 'notes.md', purge: true } },
      },
      sid,
      {
        sendRequest: (req) => {
          queueMicrotask(() => {
            void handleMCPMessage(
              { jsonrpc: '2.0', id: req.id, result: { action: 'decline' } },
              sid,
            );
          });
        },
      },
    );

    expect(callMCPToolMock).not.toHaveBeenCalled();
    const text = (res?.result as { content: Array<{ text: string }> }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ success: false, cancelled: true });
  });

  it('returns CLI-instruction fallback when client lacks capabilities.elicitation', async () => {
    const sid = 's-purge-fallback';
    await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { capabilities: {} },
      },
      sid,
      { onInitialize: () => {} },
    );

    const res = await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'knowledge_remove', arguments: { path: 'notes.md', purge: true } },
      },
      sid,
    );

    expect(callMCPToolMock).not.toHaveBeenCalled();
    expect((res?.result as { isError?: boolean }).isError).toBe(true);
    const text = (res?.result as { content: Array<{ text: string }> }).content[0].text;
    const body = JSON.parse(text);
    expect(body.fallback).toContain('monomind doc remove');
    expect(body.fallback).toContain('--purge');
  });

  it('leaves a global purge to the tool, which refuses it (CLI-only)', async () => {
    const sendRequest = vi.fn();
    await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'knowledge_remove',
          arguments: { path: 'n.md', purge: true, global: true },
        },
      },
      's-purge-fallback',
      { sendRequest },
    );
    expect(sendRequest).not.toHaveBeenCalled();
    expect(callMCPToolMock).toHaveBeenCalledTimes(1);
  });

  it('quotes the suggested command so a path cannot run in the shell', async () => {
    const fb = await elicitKnowledgeRemovePurge(
      { sessionId: 's-purge-fallback' },
      { path: "a $(id) `x` 'q'.md", scope: '; rm x' },
    );
    expect(fb.status === 'fallback' && fb.cliCommand).toBe(
      `monomind doc remove 'a $(id) \`x\` '\\''q'\\''.md' --scope '; rm x' --purge`,
    );
  });

  it('does not elicit for non-purge knowledge_remove', async () => {
    const sid = 's-purge-fallback';
    await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { capabilities: {} },
      },
      sid,
      { onInitialize: () => {} },
    );

    await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'knowledge_remove', arguments: { path: 'notes.md' } },
      },
      sid,
    );

    expect(callMCPToolMock).toHaveBeenCalledTimes(1);
  });
});

describe('MCP Elicitation: org questions and signed org set diffs', () => {
  afterEach(() => {
    clearSessionElicitation('s-org-cap');
    clearSessionElicitation('s-org-nocap');
  });

  it('answers pending org questions via form mode when supported and falls back to CLI otherwise', async () => {
    await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { capabilities: { elicitation: { form: {} } } },
      },
      's-org-cap',
      { onInitialize: () => {} },
    );

    const answered = await elicitPendingOrgQuestion(
      {
        sessionId: 's-org-cap',
        sendRequest: (req) => {
          queueMicrotask(() => {
            void handleMCPMessage(
              {
                jsonrpc: '2.0',
                id: req.id,
                result: { action: 'accept', content: { answer: 'Use blue-green deploy' } },
              },
              's-org-cap',
            );
          });
        },
      },
      {
        org: 'release',
        questionId: 'q-42',
        role: 'lead',
        question: 'Which deployment strategy should we use?',
      },
    );
    expect(answered).toEqual({ status: 'answered', answer: 'Use blue-green deploy' });

    const fallback = await elicitPendingOrgQuestion(
      { sessionId: 's-org-nocap' },
      {
        org: 'release',
        questionId: 'q-42',
        role: 'lead',
        question: 'Which deployment strategy should we use?',
      },
    );
    expect(fallback.status).toBe('fallback');
    if (fallback.status === 'fallback') {
      expect(fallback.cliCommand).toContain('monomind org answer release q-42');
    }
  });

  it('approves signed org set diffs via form mode when supported and falls back to CLI otherwise', async () => {
    await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { capabilities: { elicitation: { form: {} } } },
      },
      's-org-cap',
      { onInitialize: () => {} },
    );

    const approved = await elicitOrgSetDiffApproval(
      {
        sessionId: 's-org-cap',
        sendRequest: (req) => {
          queueMicrotask(() => {
            void handleMCPMessage(
              {
                jsonrpc: '2.0',
                id: req.id,
                result: { action: 'accept', content: { approve: true, note: 'Reviewed' } },
              },
              's-org-cap',
            );
          });
        },
      },
      {
        org: 'dev-team',
        diffLines: ['- run_config.schedule: null', '+ run_config.schedule: "2h"'],
        expectHash: 'abc1234',
      },
    );
    expect(approved).toEqual({ status: 'approved', note: 'Reviewed' });

    const fallback = await elicitOrgSetDiffApproval(
      { sessionId: 's-org-nocap' },
      {
        org: 'dev-team',
        diffLines: ['- run_config.schedule: null', '+ run_config.schedule: "2h"'],
        expectHash: 'abc1234',
      },
    );
    expect(fallback.status).toBe('fallback');
    if (fallback.status === 'fallback') {
      expect(fallback.cliCommand).toContain('monomind org sign dev-team --expect-hash abc1234');
    }
  });

  it('says how many diff lines the approval form leaves out', async () => {
    await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { capabilities: { elicitation: {} } },
      },
      's-org-cap',
      { onInitialize: () => {} },
    );
    let shown = '';
    await elicitOrgSetDiffApproval(
      {
        sessionId: 's-org-cap',
        sendRequest: (req) => {
          shown = String(req.params.message);
          queueMicrotask(() => {
            void handleMCPMessage(
              { jsonrpc: '2.0', id: req.id, result: { action: 'cancel' } },
              's-org-cap',
            );
          });
        },
      },
      { org: 'dev-team', diffLines: Array.from({ length: 25 }, (_, i) => `+ line ${i}`) },
    );
    expect(shown).toContain('5 more line(s) not shown');
  });

  it('supports direct elicitKnowledgeRemovePurge fallback formatting', async () => {
    const fb = await elicitKnowledgeRemovePurge(
      { sessionId: 's-org-nocap' },
      { path: 'doc.md', scope: 'team', global: false },
    );
    expect(fb.status).toBe('fallback');
    if (fb.status === 'fallback') {
      expect(fb.cliCommand).toContain('monomind doc remove doc.md --scope team --purge');
    }
  });
});
