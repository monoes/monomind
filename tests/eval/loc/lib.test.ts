// Redaction, answer parsing, scoring, stream parsing and statistics of the
// paid localisation eval (#892). Nothing here spawns an agent or spends money.
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs helper without type declarations
import * as lib from './lib.mjs';

describe('isGoldPath', () => {
  it('keeps source files and drops tests, docs and generated trees', () => {
    expect(lib.isGoldPath('packages/@monomind/cli/src/commands/org.ts')).toBe(true);
    expect(lib.isGoldPath('packages/@monomind/cli/src/ui/server.mjs')).toBe(true);
    for (const p of [
      'packages/@monomind/cli/src/__tests__/org.test.ts',
      'tests/hooks/x.test.mjs',
      'packages/@monomind/cli/src/x.spec.ts',
      'doc/reports/a.md',
      'scripts/x.mjs',
      '.claude/helpers/hook-handler.cjs',
      'packages/@monomind/cli/.claude/helpers/hook-handler.cjs',
      'packages/@monomind/cli/dist/src/x.js',
      'pnpm-lock.yaml',
    ])
      expect(lib.isGoldPath(p), p).toBe(false);
  });
});

describe('redact', () => {
  const opts = {
    goldFiles: ['packages/@monomind/cli/src/commands/org-control.ts'],
    symbols: ['listOrgConfigFiles'],
  };

  it('removes links, paths with line numbers, code file names, gold stems and changed symbols', () => {
    const { text, removed } = lib.redact(
      '`listOrgConfigFiles` (`packages/@monomind/cli/src/commands/org.ts:76`) in org-control and org.ts, line 12, see https://x.y/z',
      opts,
    );
    expect(text).toBe('`[symbol]` (`[path]`) in [file] and [file], [line], see [link]');
    expect(removed).toContain('listOrgConfigFiles');
  });

  it('keeps data file names, Node.js and words that only contain a symbol', () => {
    const { text } = lib.redact('a .mcp.json in Node.js; listOrgConfigFilesX stays', opts);
    expect(text).toBe('a .mcp.json in Node.js; listOrgConfigFilesX stays');
  });

  it('ignores symbols and stems that can be plain words', () => {
    expect(
      lib.redact('run, execute it now; the session ends', {
        goldFiles: ['src/orgrt/session.ts'],
        symbols: ['run', 'a b', 'execute'],
      }).text,
    ).toBe('run, execute it now; the session ends');
  });

  it('keeps prose slashes and package names, redacts real paths', () => {
    const { text } = lib.redact(
      'and/or JS/TS in @monoes/monograph; see ./x/y, ~/.ssh/id_rsa, a/b/c and pkg/x.ts',
    );
    expect(text).toBe('and/or JS/TS in @monoes/monograph; see [path], [path], [path] and [path]');
  });
});

describe('leakReport', () => {
  const gold = {
    goldFiles: ['packages/x/src/orgrt/checkpoint-ops.ts', 'packages/x/src/session.ts'],
    symbols: ['resumeFromCheckpoint', 'run', 'save'],
  };

  it('lists gold file names and stems and changed symbols that survive redaction', () => {
    const r = lib.leakReport('See checkpoint-ops and resumeFromCheckpoint; we save state.', gold);
    expect(r.files).toEqual(['packages/x/src/orgrt/checkpoint-ops.ts']);
    expect(r.symbols).toEqual(['resumeFromCheckpoint', 'save']);
  });

  it('matches whole words only and ignores names too short to be telling', () => {
    const r = lib.leakReport('resumeFromCheckpointX and sessionX and a run', gold);
    expect(r).toEqual({ files: [], symbols: [] });
  });

  it('is empty for a clean prompt', () => {
    expect(lib.leakReport('the boss ends the run early', gold)).toEqual({ files: [], symbols: [] });
  });
});

describe('parseAnswer and normPath', () => {
  it('reads the last ANSWER line and normalises its paths', () => {
    const text = [
      'ANSWER: {"files": ["old.ts"]}',
      'thinking...',
      'ANSWER: {"files": ["./src/a.ts", "`/w/t/src/b.ts:12`", "src/a.ts"], "functions": ["src/a.ts::Foo.bar", "baz"]}',
    ].join('\n');
    const a = lib.parseAnswer(text, '/w/t');
    expect(a.files).toEqual(['src/a.ts', 'src/b.ts']);
    expect(a.functions).toEqual([
      { file: 'src/a.ts', name: 'Foo.bar' },
      { file: null, name: 'baz' },
    ]);
  });

  it('strips a /private prefix the agent dropped (macOS temp paths)', () => {
    expect(lib.normPath('/var/tmp/x/src/a.ts', '/private/var/tmp/x')).toBe('src/a.ts');
  });

  it('returns null without an ANSWER line or with bad JSON', () => {
    expect(lib.parseAnswer('no answer')).toBeNull();
    expect(lib.parseAnswer('ANSWER: {"files": [}')).toBeNull();
  });
});

describe('scoreAnswer', () => {
  const gold = {
    files: ['a.ts', 'b.ts'],
    functions: [
      { file: 'a.ts', name: 'foo' },
      { file: 'b.ts', name: 'bar' },
    ],
  };

  it('scores all, any and recall at each k', () => {
    const s = lib.scoreAnswer(
      {
        files: ['x.ts', 'a.ts', 'y.ts', 'z.ts', 'b.ts'],
        functions: [
          { file: 'a.ts', name: 'Klass.foo' },
          { file: null, name: 'bar()' },
        ],
      },
      gold,
    );
    expect(s.file[1]).toEqual({ all: false, any: false, recall: 0 });
    expect(s.file[3]).toEqual({ all: false, any: true, recall: 0.5 });
    expect(s.file[5]).toEqual({ all: true, any: true, recall: 1 });
    expect(s.func[1]).toEqual({ all: false, any: true, recall: 0.5 });
    expect(s.func[5].all).toBe(true);
  });

  it('a missing answer scores zero; a function in the wrong file does not count', () => {
    expect(lib.scoreAnswer(null, gold).file[10].any).toBe(false);
    const s = lib.scoreAnswer({ files: [], functions: [{ file: 'q.ts', name: 'foo' }] }, gold);
    expect(s.func[10].any).toBe(false);
  });
});

describe('parseStream', () => {
  it('reads init, tool calls, hook context, result text, cost and usage', () => {
    const lines = [
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        tools: ['Read', 'Grep'],
        mcp_servers: [{ name: 'monomind', status: 'connected' }],
        model: 'm',
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'Grep' },
            { type: 'text', text: '[MONOGRAPH_HINT] in my own words' },
          ],
        },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'hook_response',
        output:
          '{"additionalContext":"[MONOGRAPH_HINT] f found at a.ts:1\\n[MONOGRAPH_CONTEXT] f"}',
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'mcp__monomind__monograph_query' }] },
      }),
      'not json',
      JSON.stringify({
        type: 'result',
        result: 'done\nANSWER: {"files":[]}',
        total_cost_usd: 0.12,
        num_turns: 3,
        is_error: false,
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 100,
          cache_read_input_tokens: 1000,
          output_tokens: 5,
        },
      }),
    ].join('\n');
    const s = lib.parseStream(lines);
    expect(s.init.mcpServers).toEqual([{ name: 'monomind', status: 'connected' }]);
    expect(s.toolCalls).toEqual(['Grep', 'mcp__monomind__monograph_query']);
    expect(s.hookContexts).toBe(1);
    expect(s.hintBlocks).toBe(1);
    expect(s.costUsd).toBe(0.12);
    expect(lib.totalTokens(s.usage)).toBe(1115);
    expect(lib.toolSummary(s.toolCalls)).toMatchObject({ total: 2, graph: 1 });
  });
});

describe('outsidePaths', () => {
  it('flags native tool paths outside the trial directory and the linked package', () => {
    const t = (name: string, input: object) => ({ name, input });
    const inputs = [
      t('Read', { file_path: '/private/w/t/src/a.ts' }),
      t('Grep', { path: 'src' }),
      t('Glob', {}),
      t('Read', { file_path: '/w/t/src/b.ts' }),
      t('Read', { file_path: '/w/other/x.ts' }),
      t('Grep', { path: 'node_modules/@monoes/monograph' }),
      t('mcp__monomind__monograph_query', { path: '/elsewhere' }),
    ];
    expect(lib.outsidePaths(inputs, '/private/w/t')).toEqual([
      '/w/other/x.ts',
      'node_modules/@monoes/monograph',
    ]);
  });
});

describe('claudeArgs', () => {
  it('gives every arm Read, Grep and Glob only, and MCP and hooks only where the arm asks', () => {
    const grep = lib.claudeArgs({
      model: 'm',
      prompt: 'p',
      arm: {},
      maxBudgetUsd: 1,
      maxTurns: 40,
    });
    expect(grep).toContain('--strict-mcp-config');
    expect(grep[grep.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
    expect(grep[grep.indexOf('--setting-sources') + 1]).toBe('project');
    expect(grep).not.toContain('--mcp-config');
    expect(grep).not.toContain('--append-system-prompt');
    const g = lib.claudeArgs({
      model: 'm',
      prompt: 'p',
      arm: { graph: true, system: 'S' },
      mcpConfig: 'c.json',
    });
    expect(g[g.indexOf('--mcp-config') + 1]).toBe('c.json');
    expect(g[g.indexOf('--allowedTools') + 1]).toBe('mcp__monomind');
    expect(g[g.indexOf('--append-system-prompt') + 1]).toBe('S');
    const h = lib.claudeArgs({
      model: 'm',
      prompt: 'p',
      arm: { hint: 'block' },
      settingsFile: 's.json',
    });
    expect(h[h.indexOf('--settings') + 1]).toBe('s.json');
  });
});

describe('statistics', () => {
  it('exact McNemar', () => {
    expect(lib.mcnemar(0, 0).p).toBe(1);
    expect(lib.mcnemar(0, 6).p).toBeCloseTo(0.03125);
    expect(lib.mcnemar(3, 3).p).toBe(1);
  });

  it('bootstrap CI is deterministic and brackets the mean', () => {
    const d = [1, 0, 0, 1, 1, 0, 1, 1, 0, 1];
    const a = lib.bootstrapMeanCI(d, { iters: 2000 });
    expect(a).toEqual(lib.bootstrapMeanCI(d, { iters: 2000 }));
    expect(a.mean).toBeCloseTo(0.6);
    expect(a.lo).toBeLessThan(0.6);
    expect(a.hi).toBeGreaterThan(0.6);
    expect(lib.bootstrapMeanCI([]).mean).toBeNull();
  });

  it('wilson interval', () => {
    const w = lib.wilson(15, 30);
    expect(w.rate).toBe(0.5);
    expect(w.lo).toBeCloseTo(0.332, 2);
    expect(lib.wilson(0, 0).rate).toBeNull();
  });
});
