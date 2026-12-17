/**
 * `monomind context report` — what monomind and the project put into an
 * agent's context, per source, per host and per session, and whether the
 * injected items were used.
 */

import {
  buildContextReport,
  CONTEXT_HOSTS,
  CONTEXT_SOURCES,
  type ContextHost,
  type ContextSource,
} from '../context/report.js';
import type { InjectionUse } from '../context/use.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

const LABELS: Record<ContextSource, string> = {
  instructions: 'Instructions',
  listings: 'Skill/command/agent listings',
  mcpSchemas: 'MCP tool schemas',
  hookText: 'Hook text',
  memory: 'Injected memory',
};

function printUse({ sessions, items }: InjectionUse): void {
  output.writeln();
  output.writeln(output.bold('Use of injected items (Claude Code)'));
  if (items.length === 0) {
    output.writeln(output.dim('No injected items found in this project’s session transcripts.'));
    return;
  }
  output.printTable({
    columns: [
      { key: 'source', header: 'Source', width: 30 },
      { key: 'injected', header: 'Injected', width: 10, align: 'right' },
      { key: 'used', header: 'Used', width: 8, align: 'right' },
      { key: 'rate', header: 'Use rate', width: 10, align: 'right' },
    ],
    data: items.map((i) => ({
      source: i.source,
      injected: String(i.injected),
      used: String(i.used),
      rate: `${Math.round((100 * i.used) / i.injected)}%`,
    })),
  });
  output.writeln(
    output.dim(
      `From ${sessions} local session transcripts. Used means acted on before the next prompt: a lower bound, and not proof the item caused it.`,
    ),
  );
}

async function handleReport(ctx: CommandContext): Promise<CommandResult> {
  const requested = String(ctx.flags.host ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  const unknown = requested.filter((h) => !(CONTEXT_HOSTS as readonly string[]).includes(h));
  if (unknown.length > 0) {
    output.printError(`Unknown host: ${unknown.join(', ')} (one of ${CONTEXT_HOSTS.join(', ')})`);
    return { success: false, exitCode: 1 };
  }
  const prompts = Number(ctx.flags.prompts ?? 10);
  if (!Number.isInteger(prompts) || prompts < 0) {
    output.printError('--prompts takes a whole number, 0 or more');
    return { success: false, exitCode: 1 };
  }
  const report = await buildContextReport({
    projectDir: ctx.cwd || process.cwd(),
    hosts: requested.length ? (requested as ContextHost[]) : undefined,
    prompts,
    user: ctx.flags.projectOnly !== true,
    runHooks: ctx.flags.runHooks === true,
  });
  if (ctx.flags.json === true || ctx.flags.format === 'json') {
    output.printJson(report);
    return { success: true, data: report };
  }
  if (report.hosts.length === 0) {
    output.writeln('No agent host is set up here. Name one with --host.');
  }
  for (const host of report.hosts) {
    output.writeln();
    output.writeln(output.bold(host.host));
    output.printTable({
      columns: [
        { key: 'source', header: 'Source', width: 30 },
        { key: 'start', header: 'Session start', width: 15, align: 'right' },
        { key: 'prompt', header: 'Per prompt', width: 12, align: 'right' },
      ],
      data: [
        ...CONTEXT_SOURCES.map((s) => ({
          source: LABELS[s],
          start: String(host.sources[s].tokens),
          prompt: String(host.sources[s].perPrompt),
        })),
        {
          source: 'Total',
          start: String(host.sessionStartTokens),
          prompt: String(host.perPromptTokens),
        },
      ],
    });
    output.writeln(`Session of ${report.prompts} prompts: ~${host.sessionTokens} tokens`);
    for (const s of CONTEXT_SOURCES) {
      const { note, items } = host.sources[s];
      if (ctx.flags.items === true) {
        for (const i of items) output.writeln(output.dim(`  ${LABELS[s]}: ${i.name} ${i.tokens}`));
      }
      if (note) output.writeln(output.dim(`  ${LABELS[s]}: ${note}`));
    }
  }
  if (report.use) printUse(report.use);
  output.writeln();
  output.writeln(
    output.dim(
      'Tokens are estimated as bytes / 4. Not counted: the host’s own system prompt and tools, and text added around tool calls or subagents.',
    ),
  );
  return { success: true, data: report };
}

const reportCommand: Command = {
  name: 'report',
  description: 'Estimate the tokens a session is charged, and how often injected items are used',
  options: [
    {
      name: 'host',
      description: `Hosts, comma-separated (${CONTEXT_HOSTS.join(', ')})`,
      type: 'string',
    },
    { name: 'prompts', description: 'Prompts per session', type: 'number', default: 10 },
    {
      name: 'run-hooks',
      description:
        'Measure hook text by running the SessionStart and UserPromptSubmit hooks on a throwaway copy (executes the commands in .claude/settings.json)',
      type: 'boolean',
      default: false,
    },
    {
      name: 'project-only',
      description: 'Leave out user-level files under your home directory',
      type: 'boolean',
      default: false,
    },
    { name: 'items', description: 'List every item', type: 'boolean', default: false },
    { name: 'json', description: 'Print JSON', type: 'boolean', default: false },
  ],
  examples: [
    { command: 'monomind context report', description: 'Every host set up in this project' },
    {
      command: 'monomind context report --host claude --run-hooks --items',
      description: 'Claude Code, including hook text, item by item',
    },
  ],
  action: handleReport,
};

export const contextCommand: Command = {
  name: 'context',
  description: 'Measure what goes into an agent’s context',
  subcommands: [reportCommand],
  action: handleReport,
};
