// packages/@monomind/cli/__tests__/orgrt/egress-proxy-session.test.ts
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgBus } from '../../src/orgrt/bus.js';
import {
  egressProxyEnv,
} from '../../src/orgrt/egress-proxy.js';
import { Mailbox } from '../../src/orgrt/mailbox.js';
import { PolicyEngine } from '../../src/orgrt/policy.js';
import { buildClaudeRestrictions } from '../../src/orgrt/role-sandbox-restrictions.js';
import { runOneSession } from '../../src/orgrt/session-run.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { httpViaProxy } from './egress-proxy-client.js';

describe('egressProxyEnv and session-run injection', () => {
  const buses: OrgBus[] = [];
  afterEach(async () => {
    await Promise.all(buses.map((b) => b.seal()));
    buses.length = 0;
  });

  it('builds HTTP_PROXY/HTTPS_PROXY, limits NO_PROXY to loopback, and sets NODE_USE_ENV_PROXY', () => {
    const env = egressProxyEnv('http://127.0.0.1:43210', { NO_PROXY: '*,internal.local' });
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:43210');
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:43210');
    expect(env.http_proxy).toBe('http://127.0.0.1:43210');
    expect(env.https_proxy).toBe('http://127.0.0.1:43210');
    expect(env.NO_PROXY).toContain('localhost');
    expect(env.NO_PROXY).toContain('127.0.0.1');
    expect(env.NO_PROXY).toContain('::1');
    // Inherited entries (or '*') would connect directly, past the allowlist.
    expect(env.no_proxy).toBe('localhost,127.0.0.1,::1');
    expect(env.NODE_USE_ENV_PROXY).toBe('1');
  });

  it('does NOT inject egress proxy env when role leaves policy.network unset (open default)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'egress-sess-open-'));
    const bus = new OrgBus('acme', 'run-open', dir);
    buses.push(bus);
    const def = OrgDefSchema.parse({
      name: 'acme',
      roles: [{ id: 'dev', title: 'Dev', type: 'boss', runtime: 'vercel' }],
    });
    const role = def.roles[0];
    let capturedEnv: Record<string, string> | undefined;
    const runner: AgentRunner = {
      name: 'mock',
      async *run(args: AgentRunArgs) {
        capturedEnv = args.env;
        yield { type: 'result', subtype: 'success', text: 'done' };
      },
    };
    const mailbox = new Mailbox();
    mailbox.close();

    await runOneSession({
      org: 'acme',
      role,
      def,
      bus,
      policy: new PolicyEngine(role.id, role.policy ?? {}, bus, dir),
      mailbox,
      cwd: dir,
      orgRoot: dir,
      runner,
      ensureRoleDeps: () => ({ checked: [], installed: [], failed: [] }),
      deliver: async () => 'ok',
    });

    expect(capturedEnv?.HTTP_PROXY).toBe(process.env.HTTP_PROXY);
    expect(capturedEnv?.HTTPS_PROXY).toBe(process.env.HTTPS_PROXY);
  });

  it('starts the egress proxy, injects HTTP_PROXY/HTTPS_PROXY into the role env, blocks disallowed hosts on OrgBus, and shuts down after session end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'egress-sess-strict-'));
    const bus = new OrgBus('acme', 'run-strict', dir);
    buses.push(bus);
    const events: ReturnType<OrgBus['emit']>[] = [];
    bus.subscribe((e) => events.push(e));

    const upstream = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok-from-local');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const upstreamPort = (upstream.address() as { port: number }).port;

    try {
      const def = OrgDefSchema.parse({
        name: 'acme',
        roles: [
          {
            id: 'dev',
            title: 'Dev',
            type: 'boss',
            runtime: 'vercel',
            policy: {
              network: {
                allowDomains: [`127.0.0.1:${upstreamPort}`],
              },
            },
          },
        ],
      });
      const role = def.roles[0];
      let capturedProxyUrl: string | undefined;
      let allowedStatus = 0;
      let allowedBody = '';
      let blockedStatus = 0;

      const runner: AgentRunner = {
        name: 'mock',
        async *run(args: AgentRunArgs) {
          capturedProxyUrl = args.env?.HTTP_PROXY;
          expect(args.env?.HTTPS_PROXY).toBe(capturedProxyUrl);
          const proxyPort = Number(new URL(capturedProxyUrl!).port);
          const okRes = await httpViaProxy(proxyPort, `http://127.0.0.1:${upstreamPort}/hello`);
          allowedStatus = okRes.status;
          allowedBody = okRes.body;
          const denyRes = await httpViaProxy(proxyPort, 'http://blocked.invalid/nope');
          blockedStatus = denyRes.status;
          yield { type: 'result', subtype: 'success', text: 'done' };
        },
      };

      const mailbox = new Mailbox();
      mailbox.close();

      await runOneSession({
        org: 'acme',
        role,
        def,
        bus,
        policy: new PolicyEngine(role.id, role.policy ?? {}, bus, dir),
        mailbox,
        cwd: dir,
        orgRoot: dir,
        runner,
        ensureRoleDeps: () => ({ checked: [], installed: [], failed: [] }),
        deliver: async () => 'ok',
      });

      expect(capturedProxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(allowedStatus).toBe(200);
      expect(allowedBody).toBe('ok-from-local');
      expect(blockedStatus).toBe(403);
      expect(
        events.some(
          (e) =>
            e.reason === 'egress-blocked' &&
            e.from === 'dev' &&
            e.data?.host === 'blocked.invalid',
        ),
      ).toBe(true);

      // Proxy must be stopped after the session exits.
      const closedPort = Number(new URL(capturedProxyUrl!).port);
      await expect(httpViaProxy(closedPort, 'http://blocked.invalid/after')).rejects.toThrow();
    } finally {
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it('drops ports for the Claude SDK sandbox, whose domain patterns have none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'egress-sdk-ports-'));
    const guard = { level: 'read' as const, dir, env: {}, protectedGitDirs: [] };
    const r = buildClaudeRestrictions(
      guard,
      undefined,
      {
        cwd: dir,
        platform: 'linux',
        egressAllowDomains: ['llm.example:8443', 'llm.example', '[::1]:80', '::1'],
      },
      true,
    );
    expect(
      (r.sandbox as { network: { allowedDomains: string[] } }).network.allowedDomains,
    ).toEqual(['llm.example', '::1']);
  });

  it('forwards resolved policy.network allowDomains into Claude SDK sandbox network config when policy.sandbox.allowedDomains is unset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'egress-sdk-sandbox-'));
    const guard = { level: 'read' as const, dir, env: {}, protectedGitDirs: [] };

    const open = buildClaudeRestrictions(guard, undefined, { cwd: dir, platform: 'linux' }, true);
    expect((open.sandbox as { network: { allowedDomains: string[] } }).network.allowedDomains).toEqual(['*']);

    const restricted = buildClaudeRestrictions(
      guard,
      undefined,
      { cwd: dir, platform: 'linux', egressAllowDomains: ['api.anthropic.com', 'registry.npmjs.org'] },
      true,
    );
    expect(
      (restricted.sandbox as { network: { allowedDomains: string[] } }).network.allowedDomains,
    ).toEqual(['api.anthropic.com', 'registry.npmjs.org']);

    const explicitOverride = buildClaudeRestrictions(
      guard,
      { allowedDomains: ['only.sandbox.example'] },
      { cwd: dir, platform: 'linux', egressAllowDomains: ['api.anthropic.com'] },
      true,
    );
    expect(
      (explicitOverride.sandbox as { network: { allowedDomains: string[] } }).network.allowedDomains,
    ).toEqual(['only.sandbox.example']);
  });
});
