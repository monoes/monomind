// packages/@monomind/cli/src/orgrt/agent-runner-claude-settings.ts
/**
 * Coder mode (#356): pure helper that decides how ClaudeAgentRunner packages
 * the SDK's own settings-discovery/MCP/system-prompt options, kept out of
 * agent-runner-claude.ts (a shared file three parallel issues touch — see
 * /var/tmp/coder/common.md) so that file's own diff stays a small,
 * reviewable branch on the existing options object instead of inline logic.
 *
 * `settingSources: []` (the empty-array default) reproduces today's
 * isolated behavior byte-for-byte: `strictMcpConfig: true`, the in-process
 * `org` MCP server as the sole tool surface, and the caller's system prompt
 * used verbatim (no preset). Any non-empty list is "coder mode": the SDK
 * loads the requested settings sources (CLAUDE.md, skills, hooks, project +
 * user MCP servers), `strictMcpConfig` relaxes so those MCP servers aren't
 * excluded, the `org` server is merged in only when the caller actually gave
 * this turn its own tools (no caller tools = no `mcpServers` override at
 * all, letting the SDK's own discovery be the complete MCP surface), and the
 * system prompt switches to the `claude_code` preset with the caller's text
 * appended instead of replacing Claude Code's own tool-use prompt.
 */

import { claudeAliasId, parseModelId } from '../latest-models.js';
import type { OrgEffortLevel } from './cost-tier.js';

/** CSV tokens accepted by `--settings` (see doc/agent-exec-protocol.md §3.1). */
export type SettingSource = 'user' | 'project' | 'local';

export interface ClaudeSettingsOverrides {
  settingSources: SettingSource[];
  strictMcpConfig: boolean;
  /** Present only when the SDK's own `mcpServers` option should be set at
   *  all — omitted (not `{}`) so a non-none turn with no caller tools lets
   *  the SDK's settings discovery be the sole source of MCP servers. */
  mcpServers?: Record<string, unknown>;
  systemPrompt: string | { type: 'preset'; preset: 'claude_code'; append: string };
}

/** `args.orgServer` is the SDK's `createSdkMcpServer(...)` return value —
 *  typed `unknown` here to avoid pulling `@anthropic-ai/claude-agent-sdk`
 *  into this pure-logic module; the caller already has the real type. */
export function resolveClaudeSettingsOverrides(
  settingSources: SettingSource[],
  args: { systemPrompt: string; orgServer: unknown; hasCallerTools: boolean },
): ClaudeSettingsOverrides {
  if (settingSources.length === 0) {
    return {
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: { org: args.orgServer },
      systemPrompt: args.systemPrompt,
    };
  }
  return {
    settingSources,
    strictMcpConfig: false,
    ...(args.hasCallerTools ? { mcpServers: { org: args.orgServer } } : {}),
    systemPrompt: { type: 'preset', preset: 'claude_code', append: args.systemPrompt },
  };
}

/** Match Claude family + [major, minor] across direct Anthropic, Bedrock
 *  (`us.anthropic.claude-opus-5-6-20260501-v1:0`), and Vertex
 *  (`claude-sonnet-5-5@20260217`) model identifiers. */
const CLAUDE_FAMILY_VER_RE =
  /(?:^|[./])claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:$|[-@[:])/i;
/** Match unversioned Claude Mythos Preview identifiers across direct, Bedrock,
 *  and Vertex forms. */
const CLAUDE_MYTHOS_PREVIEW_RE = /(?:^|[./])claude-mythos-preview(?:$|[-@[:])/i;
/** Match bare Mythos family aliases (`mythos`, `mythos-preview`, with optional `[1m]`). */
const MYTHOS_ALIAS_RE = /^mythos(?:-preview)?(?:\[1m\])?$/i;

/** Opus 5.5+, Sonnet 5.5+, Fable 5+, and Mythos 5+/Preview return 400 on
 *  `thinking: { type: 'disabled' }`. Haiku (including 5.5), older Claude
 *  models, Bedrock/Vertex forms of those, and third-party models still accept
 *  `disabled`. */
function refusesThinkingDisabled(model: string | undefined): boolean {
  if (!model) return false;
  if (MYTHOS_ALIAS_RE.test(model) || CLAUDE_MYTHOS_PREVIEW_RE.test(model)) return true;
  const resolved = claudeAliasId(model) ?? model;
  const parsed = parseModelId(resolved);
  let family: string | undefined;
  let version: [number, number] | undefined;
  if (parsed?.runtime === 'claude') {
    family = parsed.family;
    version = parsed.version;
  } else {
    const m = CLAUDE_FAMILY_VER_RE.exec(resolved);
    if (m) {
      family = m[1].toLowerCase();
      version = [Number(m[2]), Number(m[3] ?? 0)];
    }
  }
  if (!version) return false;
  const [maj, min] = version;
  if (family === 'fable' || family === 'mythos') return maj >= 5;
  if (family === 'opus' || family === 'sonnet') return maj > 5 || (maj === 5 && min >= 5);
  return false;
}

/** Map abstract effort onto Claude SDK query options: `'off'` sends
 *  `effort: 'low'` only for models that refuse `thinking: { type: 'disabled' }`
 *  (Opus 5.5+, Sonnet 5.5+, Fable 5+, and Mythos 5+/Preview, including aliases
 *  and Bedrock/Vertex ids); every other model (Haiku 5.5, older Claude models,
 *  third-party models) gets `thinking: { type: 'disabled' }`. */
export function resolveClaudeEffortOptions(
  effort: OrgEffortLevel | undefined,
  model: string | undefined,
): { effort?: Exclude<OrgEffortLevel, 'off'>; thinking?: { type: 'disabled' } } {
  if (!effort) return {};
  if (effort !== 'off') return { effort };
  return refusesThinkingDisabled(model) ? { effort: 'low' } : { thinking: { type: 'disabled' } };
}
