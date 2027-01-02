/**
 * CLAUDE.md section generators: agent picking, build and test, security,
 * performance, second brain, code navigation and setup sections.
 */

import { mcpAddHint } from '../platform-adapters/renderers/mcp.js';
import { detectStackConventions, isCapabilityActive } from './claudemd-detect.js';
import type { InitOptions } from './types.js';

export function agentPicking(): string {
  return `## Agent & Skill Picking

- When a prompt carries a \`[PICK]\` line, use its agent/skill unless it is clearly wrong for the task.
- Before choosing a subagent yourself, call \`mcp__monomind__pick\` if that tool is available, else run \`monomind pick -t "<task>" --json\` (or \`npx -y monomind pick -t "<task>" --json\`), then use its \`name\` as \`subagent_type\`. If \`confident\` is false, nothing fits — pick yourself.
- Load a platform skill with the Skill tool; read an org skill with \`mcp__monomind__org_skill_show {"name":"<name>"}\`.
- Never invent agent names — an uninstalled \`subagent_type\` fails at spawn time.`;
}

export function securityRulesLight(): string {
  return `## Security Rules

- NEVER hardcode or commit API keys, secrets or .env files: git history keeps them
- The commit author is the user. Add no \`Co-Authored-By\` or "Generated with" line for an AI unless the user asks for one.
- Validate user input at system boundaries and sanitize file paths (directory traversal)
- Run \`npx monomind security scan\` after security-related changes`;
}

// GH #412: a command line is emitted only for a step the project actually
// has (see detectStackConventions), and the section is dropped when it has
// none — an \`npm run lint\` that does not exist is an instruction that fails.
export function buildAndTest(options: InitOptions): string {
  const { build, test, lint } = detectStackConventions(options.targetDir);
  const commands = [build, test, lint].filter(Boolean);
  if (commands.length === 0) return '';
  const rules = [
    ...(test ? ['- Run the tests after changing code.'] : []),
    ...(build ? ['- Check that the build succeeds before committing.'] : []),
  ];
  return `## Build & Test

\`\`\`bash
${commands.join('\n')}
\`\`\`${rules.length ? `\n\n${rules.join('\n')}` : ''}`;
}

export function securitySection(): string {
  return `## Security Protocol

- NEVER hardcode or commit API keys, secrets or .env files: git history keeps them
- The commit author is the user. Add no \`Co-Authored-By\` or "Generated with" line for an AI unless the user asks for one.
- Validate all user input at system boundaries using Zod schemas
- Sanitize file paths to prevent directory traversal attacks
- Use parameterized queries; concatenated SQL strings allow injection
- Run a security audit after any authentication or authorization changes

### Security Scanning
\`\`\`bash
npx monomind security scan --depth deep
npx monomind security audit --action list
npx monomind security cve --list
\`\`\`
`;
}

export function performanceSection(): string {
  return `## Performance Optimization Protocol

- Benchmark before and after a performance change, so the gain is measured
- Profile before optimizing; guesses about bottlenecks are often wrong
- Prefer algorithmic improvements over micro-optimizations
- Prefer indexed (HNSW) vector search over brute-force scans for pattern lookup
- Keep memory reduction within 50-75% target with quantization

### Performance Tooling
\`\`\`bash
npx monomind performance benchmark --suite all
npx monomind performance bottleneck --component "[component]"
npx monomind performance metrics --format text
\`\`\`
`;
}

// Emitted only where `init` activated the documents capability — every other
// project paid for this section on every request without having an index.
export function secondBrainSection(options: InitOptions): string {
  if (!isCapabilityActive(options.targetDir, 'documents')) return '';
  return `## Second Brain — Document Knowledge Base

This project's documents are indexed for semantic search. Before answering business, compliance, legal, or organizational questions:
- Call \`mcp__monomind__knowledge_search\` (add \`store: "project"\` or \`"global"\` to search one brain only; default merges both, global hits are labeled \`[global]\`)
- Ground the answer in the returned excerpts and cite the source document name
- Add with \`mcp__monomind__knowledge_ingest\`; retract a wrong or stale document with \`mcp__monomind__knowledge_remove\``;
}

export function monographSection(): string {
  return `## Code Navigation

- Use \`mcp__monomind__monograph_impact\` for callers and tests to run; grep is fine for locating text.
- For work across several files, \`mcp__monomind__monograph_brief\` (pass \`task\`) returns entry points, covering tests and docs.`;
}

export function setupAndBoundary(options: InitOptions): string {
  return `## Quick Setup

\`\`\`bash
# Add MCP server — code graph (monograph), pick, knowledge base and memory tools
${mcpAddHint(options.mcp?.pin)}

# Verify everything works
npx monomind doctor --fix
\`\`\`

> **Package name changed:** Use \`monomind\` (not \`@monomind/cli@latest\` which is the old name and returns 404).

## Claude Code vs CLI Tools

- Claude Code's Task tool handles ALL execution: agents, file ops, code generation, git
- CLI tools handle coordination via Bash: memory, hooks, routing
- When the user names an installed coding agent ("run an agy agent", "ask codex to…", "use grok"), run it right away with \`monomind agent exec --runtime <id or binary> --prompt "…"\` (add \`--access full --cwd <dir>\` for file output) without asking first. The \`[AGENT_RUNTIMES]\` session line lists what is installed; on an \`auth\` error, give the user the login command

## Support

- Documentation: https://github.com/monoes/monomind
- Issues: https://github.com/monoes/monomind/issues`;
}
