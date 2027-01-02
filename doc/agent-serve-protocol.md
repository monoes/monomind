# Agent Serve Protocol (capability `agent-serve`)

`monomind agent serve` runs many [`agent exec`](agent-exec-protocol.md) turns in one process. A turn starts no new Node process, for a claude conversation usually no new claude CLI, and for `--runtime vercel` keeps the `ai` SDK and provider clients warm in-process. `agent exec` is unchanged.

Stdio only: NDJSON frames on stdin, NDJSON events on stdout, diagnostics on stderr. There is no socket and no network listener.

```
monomind agent serve [--protocol 1] [--max-concurrent 8] [--max-warm 4] [--idle-timeout 600] [--claude-path <p>]
```

## 1. Which event to finish on

| Event | What is final |
|---|---|
| `result` | The answer text, usage and cost. Safe to show and store. It is sent when the runtime reports it, not after the CLI exits. |
| `done` | The turn. Every turn gets exactly one, including failed and cancelled turns that have no `result`. |

Finish on `done`. Send the conversation's next turn only after it: a turn sent earlier still works but starts a new CLI. With `--access full`, `done` follows `result` by the time of one process scan and carries `background_pids`.

For `agent exec` the same two events apply, and there is no need to wait for the process to exit after `done`.

## 2. Frames

The first line out is `{"v":1,"type":"ready","version","capabilities","pid","max_concurrent"}`.

| Frame in | Meaning |
|---|---|
| `{"type":"turn","turn":"<id>","args":[...],"prompt","env","profile","conversation"}` | Run a turn. |
| `{"type":"cancel","turn":"<id>"}` | Cancel it. Ignored if it already ended. |
| `{"type":"tool_result","turn":"<id>","id":"<call id>","ok","result"}` | Answer a `tool_call` (exec §4.3 plus `turn`). |
| `{"type":"close","profile","conversation"}` | End kept CLIs that match. With neither field, all of them. A matching turn that is running does not keep its CLI; cancel it separately. |

- `args` are the flags of `agent exec`. `--cwd` is required and absolute. `--env` and `--claude-path` are refused. Give file flags absolute paths. `--tools stdio` is needed only to declare tools; `cancel` always works.
- `prompt` may replace `--prompt` / `--prompt-file`.
- `env` adds variables for this turn's agent process, like `--env`. It cannot remove one, and it does not configure monomind itself. Start the server without session tokens or other per-turn variables in its own environment, and start one server per `HOME`.
- Closing stdin cancels running turns, ends every kept CLI and exits.
- Once the server is shutting down (stdin closed, SIGINT/SIGTERM, or an oversized frame) it starts no turn. A `turn` frame that arrives then gets `error` (`shutting-down`) and `done` (`exit_code` 1); any other frame gets `error` (`shutting-down`).
- A frame (one line) may not exceed 10 MiB. The server sends `error` (`frame-too-large`, fatal, no `turn`), cancels running turns, ends every kept CLI and exits with status 1. Every other shutdown exits 0.

Events are those of `agent exec`, each with `"turn":"<id>"`. New error codes: `bad-request` (refused turn, `exit_code` 2), `busy` (past `--max-concurrent`) and `bad-frame`. `start.pid` is the server: never signal it to stop one turn, send `cancel`.

## 3. Differences from `agent exec`

- Turns do not join the agent mesh.
- All turns share one process. If it dies, every running turn is lost: restart it and `--resume`.
- The server keeps the monomind and claude versions it started with. Restart it after an upgrade.

## 4. When a claude CLI is kept

All of these must hold, otherwise the turn starts a new CLI (with `--resume` if given):

- the runtime is `claude` (every other runtime reuses only the Node process, except `vercel` below which also caches in-process SDK clients);
- the turn has a `conversation`, and `--resume` names the session that CLI reported;
- everything fixed at CLI start is identical: `profile`, `conversation`, `env`, system prompt content, tools and their schemas, `--access`, `--cwd`, `--model`, `--effort`, `--settings`, `--sandbox`, `--allow-bash-prefix`, `--max-turns` and any other flag except the prompt, attachments, timeouts and budget;
- the session's transcript is unchanged since that CLI's last turn (nothing else continued the session);
- the previous turn succeeded. An error, cancel, timeout, budget stop or a message arriving between turns ends the CLI. So does a turn that left a native background task running.

## 5. What a kept CLI means for the caller

- At most `--max-warm` idle CLIs, each for at most `--idle-timeout` seconds.
- It does not reread what claude reads at startup (CLAUDE.md, settings, MCP config, skills). Send `close` after changing them, and on logout or account switch.
- Its MCP servers and hooks keep running between turns, with the environment of the turn that started it.
- A turn that ends normally but is not kept (a failed result, an unknown cost, a `close` for its conversation) ends its CLI by closing its input, the way a one-shot exec's CLI ends: nothing is signalled, and the CLI exits when its own background work does.
- A turn that has native background work (a background tool call or subagent) is ended the same way after its `result`, and is not cut off earlier than a one-shot `agent exec` would be: only the turn's own `--timeout-ms`, a `cancel` or server shutdown end it.
- Cancel, timeout, budget stop, a runner error and a message arriving between turns kill the CLI's process tree. With `--access full` that includes background jobs that earlier turns of the same CLI left running: a CLI is shared by the turns of a conversation and cannot be ended without its tree.

### Per-turn credentials

`env` is part of the reuse key, so a token that changes every turn means a new CLI every turn. A running CLI, its MCP servers and its earlier background jobs cannot be given a new environment safely. To keep the CLI, keep the credential out of it: declare the privileged actions as `--tools stdio` tools and run them in the caller, which knows which turn each `tool_call` belongs to. Between turns no tool call is answered.

## 6. Direct-API (`--runtime vercel`, capability `agent-exec-direct-api`)

`agent serve` preloads the `ai` SDK at startup and caches constructed Vercel provider clients in an LRU pool (with `--idle-timeout` expiry) keyed by a SHA-256 digest of `(vendor, package, factory, baseUrl, credential, profile)` — raw API keys are never stored in cache keys or emitted in events. Each turn's `env`, API key, access mode (`scoped` only; `full` and `read` are refused), caller tools, and session history (scoped under `sessions/serve/<hash(profile, conversation)>`) stay isolated from other turns. Sending `close` without `conversation` (for a `profile`, or with neither field) evicts matching cached provider clients. Claude subscription OAuth tokens (`CLAUDE_CODE_OAUTH_TOKEN`, `sk-ant-oat*`) are refused with `error {code:"auth", fatal:true}` only when they are the credential actually sent to Anthropic's own API (configured API keys taking precedence and custom base URLs / gateways keep working).
