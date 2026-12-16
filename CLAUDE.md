<!-- monomind-block:claude-md -->
# Claude Code Configuration - Monomind

## Build & Test

```bash
pnpm run build        # before committing
pnpm test             # root project only (tests/), about a minute
pnpm run test:all:run # what CI runs (every package's tests too), about five minutes
pnpm run lint
```

- Run the tests after changing code. `pnpm test` skips `packages/*/src/__tests__` and `packages/*/__tests__`, so run `pnpm run test:all:run` before calling a change green.
- If `/tmp` has a per-user quota (EDQUOT in tests or doc-count scripts), point `TMPDIR` at a directory with room, e.g. `TMPDIR=/var/tmp/<dir>`.

## Safety

- NEVER run an experiment, probe, `mv` or `bwrap` against the real `$HOME`, and never move, rename or delete anything under it: it holds the user's own files. Use a temp HOME (`mktemp -d`), point `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` and `XDG_RUNTIME_DIR` into it, and unset `CARGO_HOME`, `RUSTUP_HOME`, `MISE_*`, `PNPM_HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `MONOMIND_HOME` and similar, as `tests/setup/isolated-home.global.ts` does (#544). `MONOMIND_TEST_HOME_GUARD=strict` fails a test run that changed the real home's top level.
- NEVER hardcode or commit API keys, secrets, credentials or `.env` files.
- Validate input at system boundaries and sanitize file paths against directory traversal.
- After security-related changes run `pnpm audit` and `npx monomind security scan`.

## Working Rules

- Do what was asked. Add a file only when the task needs it, and no docs or README files unasked.
- State assumptions; if a request has several readings, or a simpler approach exists, say so.
- Change only what the request needs and match the existing style. Remove what your change made unused; leave other dead code.
- For a bug, write a test that reproduces it, then make it pass.
- Keep files under 500 lines and public APIs typed. New code prefers mock-first (London School) TDD.

## Layout

- Keep new files out of the root. Source: `/packages`; tests: `/tests`; config: `/config`; scripts: `/scripts`; examples: `/examples`.
- `/doc` is the GitHub Pages site and ADRs (`doc/concepts`, `doc/commands`, `doc/adrs`); `/docs` holds plans and platform notes.
- `AGENTS.md`, `GEMINI.md` and `opencode.json` stay at the root because the tools that read them look there.

## Pointers

- Code graph: use `mcp__monomind__monograph_impact` for callers and tests to run; grep is fine for locating text. `monograph_brief` gives entry points for work across several files. Language coverage: `packages/@monomind/monograph/README.md`.
- Agents and skills: follow a prompt's `[PICK]` line unless it is clearly wrong. To choose one yourself, call `mcp__monomind__pick` (CLI: `monomind pick -t "<task>" --json`); a `confident: false` result means nothing fits, and an uninstalled agent name fails at spawn time.
- Business, compliance, legal or organizational questions: search `mcp__monomind__knowledge_search` first and cite the document, and whether it came from the `[global]` brain.
- Spawn independent agents in one message and wait for their results instead of polling.
- When the user names an installed coding agent ("ask codex to…"), run `monomind agent exec --runtime <id or binary> --prompt "…"` (`--access full --cwd <dir>` for file output) without asking first. The `[AGENT_RUNTIMES]` session line lists what is installed; on an `auth` error, give the user the login command.
- CLI reference: `npx monomind --help`. Docs and issues: https://github.com/monoes/monomind

<!-- /monomind-block:claude-md -->
<!-- monomind:start instructions:claude -->
# Monomind

Use the `monomind` MCP tools for graph navigation, impact analysis, memory, and organization work.
For multi-step work, load only the applicable `mastermind-*` skill; do not load all workflows at once.
If MCP is unavailable, run `npx -y monomind@latest doctor` and use `npx -y monomind@latest` commands.
<!-- monomind:end instructions:claude -->
