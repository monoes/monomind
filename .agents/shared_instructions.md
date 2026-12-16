<!-- monomind-block:shared-instructions -->
# monomind — Shared Agent Instructions

> Prepended to every agent prompt, cut at 1500 characters. Put your own edits outside the `monomind-block` markers.

monomind: an open-source TypeScript CLI and MCP server for coding agents (pnpm workspaces, vitest, sqlite). Source in `packages/`, root tests in `tests/`; keep files under 500 lines.

```bash
pnpm install
pnpm run build
pnpm run test:all:run   # what CI runs; `pnpm test` covers tests/ only
pnpm run lint
```

- Stay inside your assigned task scope.
- Write tests with the code and run them before reporting done.
- Never commit secrets or API keys.
- Parameterise SQL; do not silently swallow errors.
- Conventional commits: `type(scope): description`.
- When handing off, list files changed and key decisions. If blocked, stop and say why.
<!-- /monomind-block:shared-instructions -->

## Project Rules

- When a commit resolves an issue, put `Fixes #N` in the body — a bare `(#N)` leaves the issue open
