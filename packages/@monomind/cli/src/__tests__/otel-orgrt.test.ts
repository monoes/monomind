import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrgBus } from '../orgrt/bus.js';
import { Mailbox } from '../orgrt/mailbox.js';
import { attachOtelBusSubscriber } from '../orgrt/otel-bus.js';
import {
  childEnvWithTraceparent,
  readEnvelopeTraceparent,
  stampEnvelopeTraceparent,
} from '../orgrt/otel-propagate.js';
import { PolicyEngine } from '../orgrt/policy.js';
import { runOneSession } from '../orgrt/session-run.js';
import { parseTraceparent } from '../telemetry/otel-context.js';
import { OtlpSpanExporter } from '../telemetry/otel-exporter.js';

// Assembled at runtime so the pre-commit secret scan does not read it as real.
const FAKE = 'not-a-real-value'.repeat(2);

interface OtlpSpanWire {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes?: Array<{ key: string; value: Record<string, unknown> }>;
  status?: { code: number; message?: string };
}

function attrMap(
  attrs: Array<{ key: string; value: Record<string, unknown> }> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of attrs ?? []) {
    if ('stringValue' in a.value) out[a.key] = a.value.stringValue;
    else if ('intValue' in a.value) out[a.key] = Number(a.value.intValue);
    else if ('doubleValue' in a.value) out[a.key] = a.value.doubleValue;
    else if ('boolValue' in a.value) out[a.key] = a.value.boolValue;
  }
  return out;
}

describe('orgrt OTel bus subscriber and W3C traceparent propagation', () => {
  let server: Server;
  let baseUrl: string;
  const receivedSpans: OtlpSpanWire[] = [];
  const tempDirs: string[] = [];
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (raw) {
          const parsed = JSON.parse(raw) as {
            resourceSpans?: Array<{
              scopeSpans?: Array<{ spans?: OtlpSpanWire[] }>;
            }>;
          };
          for (const rs of parsed.resourceSpans ?? []) {
            for (const ss of rs.scopeSpans ?? []) {
              for (const s of ss.spans ?? []) receivedSpans.push(s);
            }
          }
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    receivedSpans.length = 0;
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  function mkBusDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'otel-bus-'));
    tempDirs.push(dir);
    return dir;
  }

  it('has zero overhead on OrgBus when MONOMIND_OTLP_ENDPOINT is unset', async () => {
    delete process.env.MONOMIND_OTLP_ENDPOINT;
    const bus = new OrgBus('alpha', 'run-0', mkBusDir());
    expect(bus.otel).toBeUndefined();
    bus.emit({
      type: 'usage',
      from: 'boss',
      data: { tokens: 100, tokens_in: 60, tokens_out: 40, cost_usd: 0.01 },
    });
    await bus.seal();
    expect(receivedSpans.length).toBe(0);
  });

  it('automatically subscribes OrgBus when MONOMIND_OTLP_ENDPOINT is set and emits gen_ai.* spans', async () => {
    process.env.MONOMIND_OTLP_ENDPOINT = baseUrl;
    delete process.env.MONOMIND_OTEL_CAPTURE_CONTENT;

    const bus = new OrgBus('alpha', 'run-1', mkBusDir());
    expect(bus.otel).toBeDefined();

    bus.emit({
      type: 'usage',
      from: 'coder',
      data: {
        tokens: 1500,
        tokens_in: 1000,
        tokens_out: 300,
        cache_read: 150,
        cache_creation: 50,
        cost_usd: 0.0125,
        model: 'claude-sonnet-4-6',
      },
    });

    bus.emit({
      type: 'tool',
      from: 'coder',
      tool: 'Bash',
      decision: 'allow',
      msg: 'SECRET_PROMPT_OR_CMD',
      data: { call_id: 'call-1', input: { command: 'cat /etc/secret' } },
    });

    bus.emit({
      type: 'tool_result',
      from: 'coder',
      tool: 'Bash',
      data: {
        call_id: 'call-1',
        ok: true,
        duration_ms: 42,
        output: 'SECRET_FILE_BODY_OUTPUT',
      },
    });

    const bossTp = bus.otel!.getRoleTraceparent('boss');
    const stampedMsg = stampEnvelopeTraceparent('SECRET_HANDOFF_BODY', bossTp);
    bus.emit({
      type: 'message',
      from: 'boss',
      to: 'coder',
      subject: 'implement otel',
      msg: stampedMsg,
    });

    await bus.seal();

    expect(receivedSpans.length).toBeGreaterThanOrEqual(3);

    const usageSpan = receivedSpans.find(
      (s) => attrMap(s.attributes)['gen_ai.operation.name'] === 'chat',
    );
    expect(usageSpan).toBeDefined();
    const uAttrs = attrMap(usageSpan!.attributes);
    expect(uAttrs['gen_ai.usage.input_tokens']).toBe(1000);
    expect(uAttrs['gen_ai.usage.output_tokens']).toBe(300);
    expect(uAttrs['gen_ai.usage.cache_read.input_tokens']).toBe(150);
    expect(uAttrs['gen_ai.usage.cache_creation.input_tokens']).toBe(50);
    expect(uAttrs['gen_ai.usage.total_tokens']).toBe(1500);
    expect(uAttrs['gen_ai.usage.cost_usd']).toBe(0.0125);
    expect(uAttrs['gen_ai.request.model']).toBe('claude-sonnet-4-6');
    expect(uAttrs['gen_ai.agent.name']).toBe('coder');
    expect(uAttrs['monomind.org']).toBe('alpha');
    expect(uAttrs['monomind.run']).toBe('run-1');

    const toolSpan = receivedSpans.find(
      (s) => attrMap(s.attributes)['gen_ai.operation.name'] === 'execute_tool',
    );
    expect(toolSpan).toBeDefined();
    const tAttrs = attrMap(toolSpan!.attributes);
    expect(tAttrs['gen_ai.tool.name']).toBe('Bash');
    expect(tAttrs['gen_ai.agent.name']).toBe('coder');
    expect(toolSpan!.status?.code).toBe(1);

    const msgSpan = receivedSpans.find(
      (s) => attrMap(s.attributes)['gen_ai.operation.name'] === 'agent_message',
    );
    expect(msgSpan).toBeDefined();
    expect(msgSpan!.traceId).toBe(usageSpan!.traceId);

    // Privacy: no prompt or file bodies captured when MONOMIND_OTEL_CAPTURE_CONTENT is unset
    const serialized = JSON.stringify(receivedSpans);
    expect(serialized).not.toContain('SECRET_PROMPT_OR_CMD');
    expect(serialized).not.toContain('SECRET_FILE_BODY_OUTPUT');
    expect(serialized).not.toContain('SECRET_HANDOFF_BODY');
    expect(serialized).not.toContain('/etc/secret');
  });

  it('captures message and tool content ONLY when MONOMIND_OTEL_CAPTURE_CONTENT=1', async () => {
    delete process.env.MONOMIND_OTLP_ENDPOINT;
    const bus = new OrgBus('alpha', 'run-cap', mkBusDir());
    const exporter = new OtlpSpanExporter({ endpoint: baseUrl, flushIntervalMs: 0 });
    const sub = attachOtelBusSubscriber(bus, {
      exporter,
      env: { MONOMIND_OTLP_ENDPOINT: baseUrl, MONOMIND_OTEL_CAPTURE_CONTENT: '1' },
    });
    expect(sub).not.toBeNull();

    bus.emit({
      type: 'tool_result',
      from: 'coder',
      tool: 'Read',
      data: { call_id: 'c2', ok: true, duration_ms: 5, output: 'CAPTURED_TOOL_OUTPUT' },
    });
    bus.emit({
      type: 'message',
      from: 'boss',
      to: 'coder',
      subject: 'go',
      msg: 'CAPTURED_MSG_BODY',
    });

    await sub!.settle();
    sub!.unsubscribe();
    await bus.seal();

    const serialized = JSON.stringify(receivedSpans);
    expect(serialized).toContain('CAPTURED_TOOL_OUTPUT');
    expect(serialized).toContain('CAPTURED_MSG_BODY');
  });

  it('propagates W3C traceparent through org_send envelopes and agent exec child env', () => {
    const parentTp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const stamped = stampEnvelopeTraceparent('[trace chn_1 hop=1]\nhello', parentTp);
    expect(readEnvelopeTraceparent(stamped)).toBe(parentTp);

    // When unset, stampEnvelopeTraceparent is a no-op
    expect(stampEnvelopeTraceparent('plain body', undefined)).toBe('plain body');

    // agent exec child env: zero overhead / unchanged when neither TRACEPARENT nor endpoint is set
    const untouched = childEnvWithTraceparent({ FOO: '1' }, {});
    expect(untouched.TRACEPARENT).toBeUndefined();
    expect(untouched.FOO).toBe('1');

    // Tracing off: an ambient TRACEPARENT is left to plain env inheritance
    expect(childEnvWithTraceparent({ FOO: '1' }, { TRACEPARENT: parentTp })).toEqual({ FOO: '1' });

    // agent exec records no span, so the parent is forwarded as is (no phantom parent)
    const propagated = childEnvWithTraceparent(
      { FOO: '1' },
      { TRACEPARENT: parentTp, MONOMIND_OTLP_ENDPOINT: baseUrl },
    );
    expect(propagated.TRACEPARENT).toBe(parentTp);

    // When endpoint is set without parent TRACEPARENT, mints a fresh traceparent for the child
    const minted = childEnvWithTraceparent({}, { MONOMIND_OTLP_ENDPOINT: baseUrl });
    expect(parseTraceparent(minted.TRACEPARENT)).not.toBeNull();
  });

  function exported(env: Record<string, string> = {}) {
    delete process.env.MONOMIND_OTLP_ENDPOINT;
    const bus = new OrgBus('alpha', 'run-x', mkBusDir());
    const exporter = new OtlpSpanExporter({ endpoint: baseUrl, flushIntervalMs: 0 });
    const sub = attachOtelBusSubscriber(bus, {
      exporter,
      env: { MONOMIND_OTLP_ENDPOINT: baseUrl, ...env },
    })!;
    return { bus, sub };
  }

  it('links every parentSpanId to an exported span, across org_send hops', async () => {
    const { bus, sub } = exported();
    const body = stampEnvelopeTraceparent('hi', sub.getRoleTraceparent('boss'));
    bus.emit({ type: 'message', from: 'boss', to: 'coder', msg: body });
    sub.recordEnvelopeTraceparent('coder', body);
    bus.emit({ type: 'usage', from: 'coder', data: { tokens: 1 } });
    await sub.settle();

    const ids = new Set(receivedSpans.map((s) => s.spanId));
    for (const s of receivedSpans) {
      if (s.parentSpanId) expect(ids.has(s.parentSpanId)).toBe(true);
    }
    const msg = receivedSpans.find((s) => s.name === 'org.send')!;
    const chat = receivedSpans.find((s) => s.name === 'chat')!;
    expect(chat.parentSpanId).toBe(msg.spanId);
  });

  it('keys an org-qualified recipient by its role', async () => {
    const { bus, sub } = exported();
    bus.emit({ type: 'xorg', from: 'beta:boss', to: 'alpha:coder', msg: 'hi' });
    bus.emit({ type: 'usage', from: 'coder', data: { tokens: 1 } });
    await sub.settle();
    const msg = receivedSpans.find((s) => s.name === 'org.xorg_send')!;
    expect(receivedSpans.find((s) => s.name === 'chat')!.parentSpanId).toBe(msg.spanId);
  });

  it('omits message subject and denial reason text unless content capture is on', async () => {
    const { bus, sub } = exported();
    bus.emit({ type: 'message', from: 'a', to: 'b', subject: 'PRIVATE_SUBJECT', msg: 'x' });
    bus.emit({
      type: 'tool',
      from: 'a',
      tool: 'WebFetch',
      decision: 'deny',
      reason: 'domain PRIVATE_HOST not allowed',
    });
    await sub.settle();
    const out = JSON.stringify(receivedSpans);
    expect(out).not.toContain('PRIVATE_SUBJECT');
    expect(out).not.toContain('PRIVATE_HOST');
  });

  it('redacts secrets in captured content', async () => {
    const { bus, sub } = exported({ MONOMIND_OTEL_CAPTURE_CONTENT: '1' });
    bus.emit({ type: 'message', from: 'a', to: 'b', msg: `password=${FAKE}` });
    await sub.settle();
    const out = JSON.stringify(receivedSpans);
    expect(out).toContain('password=');
    expect(out).not.toContain(FAKE);
  });

  it('exports a tool call that never got a result when the bus settles', async () => {
    const { bus, sub } = exported();
    bus.emit({
      type: 'tool',
      from: 'a',
      tool: 'org_send',
      decision: 'allow',
      data: { call_id: 'c9' },
    });
    await sub.settle();
    expect(receivedSpans.map((s) => s.name)).toContain('execute_tool org_send');
  });

  it('names the role model on chat spans once the session reports it', async () => {
    const { bus, sub } = exported();
    sub.setRoleModel('coder', 'some-model');
    bus.emit({ type: 'usage', from: 'coder', data: { tokens: 1 } });
    await sub.settle();
    const chat = receivedSpans.find((s) => s.name === 'chat some-model')!;
    expect(attrMap(chat.attributes)['gen_ai.request.model']).toBe('some-model');
  });

  it('sets traceDurationMs on usage events so chat spans have non-zero duration', async () => {
    const { bus, sub } = exported();
    const dir = mkBusDir();
    const mailbox = new Mailbox();
    const usageEvents: Array<{ traceDurationMs?: number }> = [];
    bus.subscribe((e) => {
      if (e.type === 'usage') usageEvents.push({ traceDurationMs: e.traceDurationMs });
    });

    mailbox.push('first task');
    const runner = {
      async *run(args: { prompt: AsyncIterable<unknown> }) {
        let turn = 0;
        for await (const _ of args.prompt) {
          turn++;
          await new Promise((r) => setTimeout(r, 30));
          yield {
            type: 'assistant' as const,
            text: `reply ${turn}`,
            input_tokens: 10,
            output_tokens: 5,
          };
          yield {
            type: 'result' as const,
            subtype: 'success',
            input_tokens: 10,
            output_tokens: 5,
            cost_usd: 0.001,
          };
          if (turn === 1) {
            // Simulate an idle pause before the second mailbox message arrives.
            setTimeout(() => {
              mailbox.push('second task');
              mailbox.close();
            }, 120);
          }
        }
      },
    };

    const role = { id: 'coder', title: 'Coder', type: 'worker' as const, reports_to: 'boss' };
    await runOneSession({
      org: 'alpha',
      role,
      bus,
      policy: new PolicyEngine('coder', {}, bus, dir),
      mailbox,
      cwd: dir,
      deliver: async () => 'ok',
      runner,
    } as any);

    await sub.settle();
    sub.unsubscribe();
    await bus.seal();

    expect(usageEvents.length).toBe(2);
    expect(usageEvents[0].traceDurationMs).toBeGreaterThanOrEqual(20);
    expect(usageEvents[1].traceDurationMs).toBeGreaterThanOrEqual(20);
    // Turn 2's duration must not include the 120ms idle wait before message 2 arrived
    expect(usageEvents[1].traceDurationMs!).toBeLessThan(110);

    const chats = receivedSpans.filter(
      (s) => attrMap(s.attributes)['gen_ai.operation.name'] === 'chat',
    );
    expect(chats.length).toBe(2);
    for (const chat of chats) {
      const durNs = BigInt(chat.endTimeUnixNano) - BigInt(chat.startTimeUnixNano);
      expect(durNs).toBeGreaterThanOrEqual(20_000_000n);
    }
  });

  it('does not count idle time after a prompt the runner pulled mid-turn', async () => {
    const { bus, sub } = exported();
    const dir = mkBusDir();
    const mailbox = new Mailbox();
    const durations: number[] = [];
    bus.subscribe((e) => {
      if (e.type === 'usage') durations.push(e.traceDurationMs ?? -1);
    });

    mailbox.push('first task');
    mailbox.push('folded into the first turn');
    const result = { type: 'result' as const, subtype: 'success', input_tokens: 1 };
    const runner = {
      async *run(args: { prompt: AsyncIterable<unknown> }) {
        // Like the Claude SDK: both queued messages are pulled for one turn.
        const prompts = args.prompt[Symbol.asyncIterator]();
        await prompts.next();
        await prompts.next();
        yield result;
        setTimeout(() => {
          mailbox.push('later task');
          mailbox.close();
        }, 150);
        await prompts.next();
        await new Promise((r) => setTimeout(r, 30));
        yield result;
      },
    };

    await runOneSession({
      org: 'alpha',
      role: { id: 'coder', title: 'Coder', type: 'worker' as const, reports_to: 'boss' },
      bus,
      policy: new PolicyEngine('coder', {}, bus, dir),
      mailbox,
      cwd: dir,
      deliver: async () => 'ok',
      runner,
    } as any);

    await sub.settle();
    sub.unsubscribe();
    await bus.seal();

    expect(durations.length).toBe(2);
    expect(durations[1]).toBeGreaterThanOrEqual(20);
    expect(durations[1]).toBeLessThan(120);
  });
});
