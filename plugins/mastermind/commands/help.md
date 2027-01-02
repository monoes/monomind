---
description: Mastermind commands reference — quick overview of all skills, CLI subcommands, and MCP tools available in this session
pick: never
---

# Mastermind Help

Quick reference for all Mastermind skills and CLI commands available in this project.

## Mastermind Skills (invoke via Skill tool)

| Skill | Description |
|-------|-------------|
| `mastermind:createtask` | Decompose a prompt, spec file, or folder into tasks saved to `docs/tasks/` (add `--monotask` for board) |
| `mastermind:do` | Execute tasks from a task file (add `--file <path>`) or monotask board (`--monotask`) |
| `mastermind:ideate` | Research ideas, evaluate, elaborate, decompose — saved to `docs/ideas/` (add `--monotask` for board) |
| `mastermind:improve` | Analyze a component, research improvements, create tasks in `docs/improvements/` (`--monotask` for board) |
| `mastermind:repeat` | Repeat a prompt on a schedule (default: 15 min, 10 times) |
| `mastermind:understand` | Run semantic enrichment on the monograph knowledge graph (pack extras — `monomind packs add extras`) |
| `mastermind:specialagents` | Activate a specialist agent persona (browse categories or auto-select) (pack orgs — `monomind packs add orgs`) |
| `mastermind:memory` | Memory CLI quick reference (pack orgs — `monomind packs add orgs`) |

## Org Runtime

| Command | Description |
|-------|-------------|
| `/mastermind:createorg` | Define and save an org (pack orgs — `monomind packs add orgs`) |
| `/mastermind:runorg` | Start a saved org via the Org Runtime daemon (`monomind org run`/`serve`) — converts legacy-format config files first (pack orgs — `monomind packs add orgs`) |
| `/mastermind:stoporg` | Stop a running org (`monomind org stop`) (pack orgs — `monomind packs add orgs`) |
| `/mastermind:orgstatus` | Detailed status for a single org (pack orgs — `monomind packs add orgs`) |
| `/mastermind:orgs` | List all saved orgs (pack orgs — `monomind packs add orgs`) |

Pending tool approvals from a running org: `monomind org approvals <org>`, then `monomind org approve` / `monomind org deny` (or the dashboard's Human Input tab).

## Core CLI Commands

```bash
# Initialize project
npx monomind init wizard

# Start the orchestration system (there is no background daemon)
npx monomind start

# System diagnostics
npx monomind doctor --fix

# Agent management
npx monomind agent spawn -t coder --name my-coder
npx monomind agent list
npx monomind agent status --id <agent-id>
npx monomind agent stop <agent-id>

# Memory operations
npx monomind memory store --key "my-key" --value "my-value" --namespace patterns
npx monomind memory search --query "search terms"
npx monomind memory list --namespace patterns
npx monomind memory retrieve --key "my-key"

# Workflows (org starter templates — there is no workflow command)
npx monomind org create feature --template dev-team --goal "Build feature"
npx monomind org run feature --task "Build feature"
npx monomind org list

# Knowledge graph
npx monomind monograph build
npx monomind monograph search -q "authentication"
npx monomind monograph stats

# Pattern logging
npx monomind hooks intelligence patterns --action list
npx monomind hooks intelligence status --verbose

# Hooks
npx monomind hooks pre-task --description "task description"
npx monomind hooks post-task --task-id "id" --success true
npx monomind hooks route --task "task description"

# Session management
npx monomind session restore <session-id>   # id from: npx monomind session list
npx monomind session save

# Security
npx monomind security scan --depth full

# Performance
npx monomind performance benchmark --suite all
```

## Built-in Workflow Templates

`development`, `research`, `testing`, `security-audit`, `code-review`, `refactoring`, `custom`

## Key MCP Tools

```javascript
// Memory
mcp__monomind__memory_pattern-store({ pattern: "...", type: "..." })
mcp__monomind__memory_pattern-search({ query: "..." })

// Knowledge graph
npx monomind mcp exec -t monograph_suggest -p '{"task": "..."}'
mcp__monomind__monograph_query({ query: "..." })

// System
mcp__monomind__system_health({})
mcp__monomind__agent_health({})
```

## Support

- Documentation: https://github.com/monoes/monomind
- Issues: https://github.com/monoes/monomind/issues
