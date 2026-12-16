# Agent Serve Protocol (capability `agent-serve`)

`monomind agent serve` runs many [`agent exec`](agent-exec-protocol.md) turns in one process. A turn starts no new Node process and, for a claude conversation, usually no new claude CLI. `agent exec` is unchanged.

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

Events are those of `agent exec`, each with `"turn":"<id>"`. New error codes: `bad-request` (refused turn, `exit_code` 2), `busy` (past `--max-concurrent`) and `bad-frame`. `start.pid` is the server: never signal it to stop one turn, send `cancel`.

## 3. Differences from `agent exec`

- Turns do not join the agent mesh.
- All turns share one process. If it dies, every running turn is lost: restart it and `--resume`.
- The server keeps the monomind and claude versions it started with. Restart it after an upgrade.

## 4. When a claude CLI is kept

All of these must hold, otherwise the turn starts a new CLI (with `--resume` if given):

- the runtime is `claude` (every other runtime reuses only the Node process);
- the turn has a `conversation`, and `--resume` names the session that CLI reported;
- everything fixed at CLI start is identical: `profile`, `conversation`, `env`, system prompt content, tools and their schemas, `--access`, `--cwd`, `--model`, `--effort`, `--settings`, `--sandbox`, `--allow-bash-prefix`, `--max-turns` and any other flag except the prompt, attachments, timeouts and budget;
- the session's transcript is unchanged since that CLI's last turn (nothing else continued the session);
- the previous turn succeeded. An error, cancel, timeout, budget stop or a message arriving between turns ends the CLI. So does a turn that left a native background task running.

## 5. What a kept CLI means for the caller

- At most `--max-warm` idle CLIs, each for at most `--idle-timeout` seconds.
- It does not reread what claude reads at startup (CLAUDE.md, settings, MCP config, skills). Send `close` after changing them, and on logout or account switch.
- Its MCP servers and hooks keep running between turns, with the environment of the turn that started it.
- Cancelling a full-access turn kills the CLI's process tree, including background jobs that earlier turns of the same CLI left running.

### Per-turn credentials

`env` is part of the reuse key, so a token that changes every turn means a new CLI every turn. A running CLI, its MCP servers and its earlier background jobs cannot be given a new environment safely. To keep the CLI, keep the credential out of it: declare the privileged actions as `--tools stdio` tools and run them in the caller, which knows which turn each `tool_call` belongs to. Between turns no tool call is answered.
