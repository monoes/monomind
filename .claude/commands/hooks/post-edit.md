---
name: hooks:post-edit
description: "Deprecated: use the hooks-automation skill or monomind hooks / monomind init hooks CLI instead. Record an editing outcome in the local feedback log."
---

# hooks post-edit

> **Deprecated:** This slash command is deprecated and will be removed in a future release. Use the `hooks-automation` skill, `monomind init hooks`, or the `monomind hooks` CLI instead.

Record an editing outcome in the local feedback log.

## Usage

```bash
npx monomind hooks post-edit [options]
```

## Options

| Flag | Short | Type | Default | Description |
|---|---|---|---|---|
| `--file` | `-f` | string | `unknown` | File path that was edited |
| `--success` | `-s` | boolean | `true` | Whether the edit succeeded |
| `--outcome` | `-o` | string | — | Outcome description |
| `--metrics` | `-m` | string | — | Performance metrics, e.g. `"time:500ms,quality:0.95"` |
| `--format` | — | string | — | Output format: `json` |

## Examples

```bash
# Record successful edit
npx monomind hooks post-edit --file src/utils.ts --success true

# Record failed edit with reason
npx monomind hooks post-edit -f src/api.ts --success false -o "Type error in return type"

# With performance metrics
npx monomind hooks post-edit -f src/auth.ts --success true -m "time:200ms,quality:0.9"

# JSON output
npx monomind hooks post-edit -f src/utils.ts --format json
```

## Output

- Whether the outcome was recorded (the feedback write), and which store took it

## Claude Code Integration

Typically fired automatically via `settings.json`:

```json
{
  "hooks": {
    "PostToolUse": [{
      "matcher": "^(Write|Edit|MultiEdit)$",
      "hooks": [{
        "type": "command",
        "command": "npx monomind hooks post-edit --file '${tool.params.file_path}' --success true"
      }]
    }]
  }
}
```

## MCP Tool

```javascript
mcp__monomind__hooks_post-edit({
  filePath: "src/utils.ts",
  success: true
})
```

## See Also

- `hooks pre-edit` — get context before editing
- `hooks metrics` — view recorded routing/outcome metrics
