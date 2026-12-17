---
paths:
  - ".claude/**"
  - "packages/@monomind/cli/claude-overlay/**"
---

# Asset trees

After changing a skill, command or agent, edit the root `.claude/` copy, then run `pnpm run sync:claude-trees`. It regenerates the gitignored package, `.agents`, `.gemini` and `.kimi-code` trees (the CLI build and the test setup run it too). Files that ship but are not in the root tree live in `packages/@monomind/cli/claude-overlay/`. CI fails on `pnpm run sync:claude-trees:check`.
