# Privacy & Outbound Network Requests

Monomind's core systems — Monograph (the code graph), Memory, and MCP tool
execution — run entirely locally against files already on your machine. This
page lists every network request monomind can make on its own, without you
giving it a specific command to do so, as of the commit that last touched
this file. It is kept honest by
`packages/@monomind/cli/src/__tests__/privacy-claims.test.ts`'s §3b: rather
than trying to find every `fetch`/`httpsGet`/`http(s).request` call site (a
call-syntax-shaped detector that took three revisions to keep missing an
adjacent shape — file granularity, an aliased-fetch pattern, then `.html`
`<script src>` tags), §3b asserts that **every external host appearing
anywhere in monomind's shipped source — in a fetch call, a `<script src>`
tag, or a comment — is CLASSIFIED**: into a row in the table below, a
verdict, or a reviewed exclusion with a reason. That is deliberately not
"every host is a request" — a JSON Schema `$id`, a SARIF `$schema`, a
launchd plist DOCTYPE are hosts that appear in shipped source and are not
requests at all, and forcing a false row for one (or silently dropping it)
would be its own kind of inaccuracy. A new, unclassified host anywhere
fails the check, regardless of the shape it appears in.

**What this page does not cover: the AI runtimes' own traffic.** Monomind
runs locally and keeps its state on your machine — memory, the code graph,
the document index and org state, embedded by a local model. The AI
runtimes it drives (Claude Code, Codex, OpenCode, Kimi Code, Antigravity)
are separate programs that send your prompts and code to their model
providers, including the memory and Second Brain excerpts monomind injects.
Org roles are different: a role on an AI-SDK provider is called by monomind
itself, so monomind sends that role's prompts (including org memory and
injected excerpts) to the provider you configured. What a provider
receives and keeps is set by that runtime and provider, not by monomind.

**Scope, stated rather than implied:** this inventory covers literal
`https?://` hosts in files that ship **and** (execute **or** are served to
a client) — `.ts`/`.mjs`/`.js` source and `.html`/`.svg` served/rendered
content. It deliberately **excludes** test fixtures (`__tests__/`, which
contain deliberate SSRF-guard/browser-adapter attack hosts like
`169.254.169.254` and `metadata.google.internal` — those do not belong in
a privacy inventory at all), top-level project docs (README.md, `doc/**`),
and in-`src` reference documentation (`.md` files that ship as package
content but are neither executed nor served as a page — a design-system
citation link is not a request monomind makes). **Stated limit, not swept
under the rug:** it cannot see a runtime-assembled host
(`'https://' + host` or `` `https://${host}` ``) — no literal substring
means no static scanner, this one included, can find it.

**A second stated limit, about this page itself:** the guard verifies that
every external host found in shipped source is **reviewed and classified**
— as a table row, a verdict, or a deliberate exclusion. It does **not**
verify that the description attached to each host below is **accurate**. A
row that misdescribes what triggers a request, or misclassifies a
non-request (an XML namespace, a `$schema` string) as one, will not be
caught here — only that the host itself was not silently omitted. Read the
test, not just this page, if you need the full reasoning.

## Offline mode

Set `MONOMIND_OFFLINE=1` (or `MONOMIND_OFFLINE=true`), or add `"offline": true`
to your project config (`monomind.config.json`, `.monomind/config.json`, or a
file passed via `--config <file>`) or user config (`~/.monomind/config.json`,
or `$MONOMIND_HOME/config.json`), to stop monomind from making outbound network
requests of its own. Set `MONOMIND_OFFLINE=0` (or `false`) to override
`"offline": true` in a config file for a single command.

When offline mode is active, normal CLI commands print one line on stderr:

```
offline mode: monomind makes no network requests of its own
```

This notice is suppressed for `--json` / `--format json`, `--quiet`, `--version`,
`--help`, and MCP stdio mode (stdout in MCP stdio mode always carries only
JSON-RPC).

**What offline mode covers:**

- Startup update checks, automatic updates, and rollbacks (`monomind update`).
- `doctor` npm registry and GitHub release freshness checks (same as
  `doctor --offline`; `doctor --install` is refused).
- `security cve` NVD/OSV lookups (cached entries still display), plus `npm audit`
  in `security cve --list`, `security scan`, and `analyze deps --security`.
- Crash report uploads (crashes are still saved locally under
  `~/.monomind/pending-reports/`).
- First-use installs of heavy dependencies (`@huggingface/transformers`,
  `@anthropic-ai/claude-agent-sdk`, `@puppeteer/browsers` and Chrome,
  `monofence-ai`) and remote embedding model downloads across memory, semantic
  routing, and Monograph (`allowRemoteModels = false`; already-cached models
  still load).
- Explicit download commands (`monomind download-embeddings`,
  `monomind deps install`, `monomind init --with-embeddings`,
  `monomind doc eval --provision-model`, `monomind update`): each fails with an
  error naming `MONOMIND_OFFLINE`.
- Session-start helper self-heal (`npx -y monomind@<version> doctor --fix`),
  the session-start periodic `npm view` update check, and the `control-start.cjs`
  `npx` dashboard autostart fallback (an installed monomind is still used;
  otherwise autostart is skipped).
- Git hooks `.claude/helpers/pre-commit` and `.claude/helpers/post-commit` skip
  their `npx` calls when `MONOMIND_OFFLINE=1`/`true` is set in the environment
  (these shell hooks do not read `"offline": true` from config files).
- OpenTelemetry OTLP span export (`MONOMIND_OTLP_ENDPOINT`) to non-localhost
  collectors.
- Org runtime background `git fetch` during stale-base checks (`orgrt/stale-base.ts`).
- Hosted Jev (`api.typesafe.ai`) and any remote `MONOMIND_JEV_URL` or remote
  named provider in `decision-providers.json`.
- `monoes.me` dashboard OAuth connect, org upload, token refresh (without
  rewriting `.mcp.json` when a token cannot be refreshed offline), and the
  `monoes` MCP proxy.
- `sql.js` WASM remote fallback to `sql.js.org` (local bundled WASM still loads).
- `monograph wiki --llm`, `monograph build --llm`, `monograph watch --llm`,
  wiki LLM providers (except localhost Ollama), and `understand-analyze.mjs`
  Anthropic API calls.

**Localhost destinations stay allowed** (`localhost`, `*.localhost`,
`127.0.0.0/8`, `::1`), so local OpenJev/Ollama/dashboard/OTLP servers keep
working offline.

**What offline mode does not cover:** traffic that needs the network by nature,
uses a remote target you explicitly supply, or happens outside monomind's own
process:

- `npx monomind@latest` itself (npm/npx resolves packages before monomind
  starts).
- Your browser loading `<script>`/`<link>` assets from CDNs when you open the
  dashboard (`monomind ui`) or HTML graph visualizations.
- The AI runtimes themselves (Claude Code, Codex, OpenCode, Kimi Code,
  Antigravity) and their model providers.
- Org roles configured to run against an external AI provider, webhook endpoint
  roles (`endpoint.url`), and SSH remote org roles (`remote-hosts.json`).
- `monomind browse <url>`, `security redteam --target <url>`, `gh` GitHub MCP
  tools, org skill and catalog imports from a remote git repository, and MCP
  sampling configured with your own API key.

## The table

| Trigger | Destination | When | Opt-out |
|---|---|---|---|
| Startup update check (notify only: nothing is installed unless you run `monomind update` or opt in to auto-update) | `registry.npmjs.org` | Every normal command, rate-limited to once per 24h. Never runs on `monomind --version`, `-V`, `--help`, `-h`, or `<command> --help` (those write no files and make no requests; `--version` only reads an existing cached state for its tagline) | `MONOMIND_OFFLINE=1` / `"offline": true`, `--no-update`, `MONOMIND_AUTO_UPDATE=false`, or any CI environment (`CI=true`/`CONTINUOUS_INTEGRATION=true`) |
| `npx monomind@latest` launch | `registry.npmjs.org` — made by npx, not by monomind | Every launch through `npx monomind@latest` (a hook, MCP server entry or shell command written that way), because npx re-resolves the `latest` tag each time and downloads the package when its cached copy is older | Install it (`npm i -g monomind`) and run `monomind`, or pin an exact version (`npx monomind@<version>`). Not covered by `MONOMIND_OFFLINE` |
| Helper self-heal at session start | `registry.npmjs.org` — made by npx | At most once every 6 hours per project (outside the monomind source repo), the SessionStart hook runs `npx -y monomind@<version> doctor --fix --component helpers` in the background, detached and with its output discarded. `<version>` is the release that wrote the project's helpers (`.monomind/helpers-version.json`), never `latest`; with none recorded it does not run | `MONOMIND_OFFLINE=1` / `"offline": true`, or remove the SessionStart hook from `.claude/settings.json` |
| `doctor` version freshness | `npm view monomind version` (→ npm registry) | Every `monomind doctor` run | `MONOMIND_OFFLINE=1` / `"offline": true`, `doctor --offline`, `doctor --component <name>`, or skip `doctor` |
| `doctor` companion-tool freshness | `api.github.com/repos/monoes/mono-agent/releases/latest` | Only when you run `monomind doctor -c monoes-tools`, on macOS, with the separate `monoagentcli` tool installed | `MONOMIND_OFFLINE=1` / `"offline": true`, `doctor --offline`, or don't run that component |
| `security cve` lookup | `services.nvd.nist.gov` **first**, falling back to `api.osv.dev` only if NVD fails | Only when you run `monomind security cve` | `MONOMIND_OFFLINE=1` / `"offline": true`, or don't run that command |
| Crash report | `api.github.com/repos/<repo>/issues` | **Only after you explicitly consent** — a non-interactive crash (CI, agents, most real runs) never asks and only saves the report locally until you've answered | `MONOMIND_OFFLINE=1` / `"offline": true` (still saves locally), decline the one-time prompt, or set `MONOMIND_CRASH_REPORTING=off` up front |
| monoes.me connect | `https://monoes.me` | Only when you explicitly connect a community account via `monomind ui` → Connect (nothing is sent before you do) — and once connected, this is an **ongoing channel, not a one-shot handshake**: every MCP message for that session is forwarded to `monoes.me/api/mcp`, and org definitions are uploaded on publish | `MONOMIND_OFFLINE=1` / `"offline": true`, never connect, or Disconnect in `monomind ui` |
| Embedding/reranker model download | HuggingFace CDN (`huggingface.co`), via the `@huggingface/transformers` package or a direct fetch of the reranker classifier head | The document embedding model (about 154 MB) once, the first time something is embedded or searched (`memory store`/`search`, `doc ingest`; never during setup, in CI or in an org run), or when you run `monomind download-embeddings`, `monomind init --with-embeddings` or `monomind doc eval --provision-model`, or answer yes at `init`'s interactive prompt; the routing model on `monomind download-embeddings` or a yes at that prompt; the search reranker only on `monomind download-embeddings`, `monomind init --with-embeddings` or `monomind doc eval --provision-model` (search never downloads it) | `MONOMIND_OFFLINE=1` / `"offline": true`, or `MONOMIND_NO_AUTO_INSTALL=1` for the first-use download only; or don't run the other commands — search uses keyword matching |
| Heavy dependencies installed on first use | Your npm registry (`registry.npmjs.org` by default), and `storage.googleapis.com/chrome-for-testing-public` for Chrome | The first command that embeds text (`memory store`/`search`, `doc ingest`, `monomind download-embeddings`) installs `@huggingface/transformers` and onnxruntime (about 500 MB); a failed attempt is not retried for an hour. `monomind init` and its subcommands install it only with `--with-embeddings` or a yes at the model download prompt; otherwise the documents they index get no vectors, and they say so. The first Claude org role, `agent exec --runtime claude` or `agent models --runtime claude` installs `@anthropic-ai/claude-agent-sdk` (about 300 MB with its Claude binary, about 4 MB without it when a usable Claude Code is installed; see [An installed Claude Code](#an-installed-claude-code)). The first `monomind browse` command, or `design detect` of a URL, on a machine with **no** Chrome, Chromium or Edge installs `@puppeteer/browsers` (about 2 MB) and downloads Chrome (about 400 MB). The first OpenCode org role or `agent exec --runtime opencode` installs `@opencode-ai/sdk` (about 1 MB). Each happens once, into `~/.monomind/deps` (`$MONOMIND_HOME/deps`), with a notice on stderr; see [Install-time downloads](#install-time-downloads) | `MONOMIND_OFFLINE=1` / `"offline": true` (also blocks `monomind deps install`), or `MONOMIND_NO_AUTO_INSTALL=1`: nothing is installed automatically, and the error prints the command that does the same install by hand |
| sql.js WASM binary | `sql.js.org` | Only if the memory backend falls back to the sql.js driver **and** the WASM file bundled with the package can't be resolved locally | `MONOMIND_OFFLINE=1` / `"offline": true`, or ensure the bundled WASM resolves (the normal case) |
| Dashboard / Monograph HTML graph visualization | `fonts.googleapis.com`, `unpkg.com` (vis-network **and** the React/Babel UMD builds), `cdnjs.cloudflare.com` (sigma.js, graphology), `cdn.jsdelivr.net` (gsap, used by the dashboard's own pages and by the graphology/sigma fallback build) | Opening the dashboard via `monomind ui`, or a graph view via the `monograph_visualize`/`monograph_serve` MCP tools — these hosts are contacted by **your browser**, loading `<script>`/`<link>` tags monomind's server put in the page it served you | Don't open the dashboard or a graph view; there is no bundled-assets flag yet. Not covered by `MONOMIND_OFFLINE` |
| `/mastermind:understand` semantic analysis | `api.anthropic.com` (`packages/@monomind/cli/scripts/understand-analyze.mjs`) | Only when the script is run directly with `ANTHROPIC_API_KEY` set and without `--no-llm` — the documented `/mastermind:understand` slash command always invokes it with `--no-llm` itself, so the *documented* path never calls out | `MONOMIND_OFFLINE=1` / `"offline": true`, pass `--no-llm` yourself if invoking the script directly, or don't set `ANTHROPIC_API_KEY` in that shell |
| Jev decision model (agent/skill picking) | The host in `MONOMIND_JEV_URL` (self-hosted OpenJev or any compatible server), `api.typesafe.ai` when **both** `TYPESAFE_API_KEY` and `MONOMIND_JEV_HOSTED=1` are set, and the `baseUrl` of each named provider you add with `monomind decision providers configure` (stored in `.monomind/decision-providers.json` or `~/.monomind/decision-providers.json`; the file holds the name of an environment variable for the key, never the key). Provider kinds: `systemone`, and `openai` (an OpenAI-compatible chat-completions server: it receives the same text and candidates, one request per question, and your key goes only to that provider's own host), and `anthropic` (the Messages API, `api.anthropic.com` or the `baseUrl` you set: the same content, repeated for each of `samples` requests per question; never used by the prompt hook), and `hf-zeroshot` (a Hugging Face zero-shot classification endpoint at the `baseUrl` you set: the same text, with the candidate descriptions as labels). Every kind receives the same request content described here, and the catalog gate `--target jev` applies to all of them | Only when configured that way. Credential-shaped text is masked first. Then: **every prompt you type** (the UserPromptSubmit hook picks an agent and skill), each `monomind route semantic` / `agent --task` / `pick` / `org skills search` call, and in running orgs each task title (skill suggestion) and each `org_task` with `assignee: "auto"`. With the text go the candidates it chooses between (a keyword-ranked shortlist of up to 30 agents and 30 skills per request): agent names and descriptions (your project's `.claude/agents` and your user agents in `~/.claude/agents`), org role titles and responsibilities, and the names and descriptions of skills from your project (`.claude/skills`, `.claude/commands`), your user skills in `~/.claude/skills`, and the Org skill library. Each description is cut to 160 characters; skill bodies and agent prompts are never sent. Catalog skills (`monomind catalog`) are included only while this project's catalog state lists them active with `--target jev` and their stored package still verifies; with no readable catalog state, none are sent. `monomind doctor -c jev` sends one fixed probe sentence; the full `doctor` run sends nothing. | `MONOMIND_OFFLINE=1` / `"offline": true` (skips remote providers; localhost stays allowed), unset `MONOMIND_JEV_URL` / `MONOMIND_JEV_HOSTED`, run `monomind decision providers remove`, or set `MONOMIND_JEV=off` (turns off every provider) |

## Verdicts on hosts found during the audit that aren't in the table

- **`api.fallow.cloud`** and **`monograph.dev`** — **removed** (#885, which closes the item tracked as **i-097**). The unwired monograph files that named them (a coverage upload client, a license client, and generators of JSON Schema identifiers) are deleted; no shipped source names either host.
- **`api.anthropic.com`** (`packages/@monomind/mcp/src/sampling.ts:322`, inside `createAnthropicProvider`) — **unreachable**. Zero callers of `createAnthropicProvider` and zero callers of `registerLLMProvider` anywhere outside this file's own definition/re-export; `sampling/createMessage` returns "No LLM provider available" rather than reaching this branch. Dead code, not a live leak.
- **`api.openai.com`** (`packages/@monomind/monograph/src/wiki/providers.ts:67`) — **unreachable in practice**. Its one caller, `wiki-generator.ts:156`, is gated on an `llmConfig` value that no non-test code path ever sets; the MCP `monograph_wiki_build` tool takes the local `claude --print` branch instead. Dead in the sense that nothing in this repo currently drives execution there — flagged here rather than removed, since a future caller supplying `llmConfig` would be a legitimate, user-configured use (same category as the external-provider bullet below), not a defect.
- **`github.com` (`api.version` update check)** (`packages/@monoes/monodesign/skill/scripts/context-update.mjs`'s `fetchLatestSkillVersion`) — **unreachable**. `computeUpdateDirective()` returns `null` unconditionally before this call is ever reached (an explicit `eslint-disable-next-line no-unreachable` marks the rest as a deliberate stub) — the monodesign skill's own update checking was disabled in favor of monomind's own update flow. Dead code, not a live leak.

## Install-time downloads

The table above covers what monomind does once installed. Installing it is
a separate matter: some dependencies run install scripts that download
binaries. Measured by installing this repository's packed tarballs (the
packages as they will be published, with `scripts/pack-workspace-closure.mjs`)
into an empty prefix on Linux x64 with Node 26 and npm 11, before and after
[#428](https://github.com/monoes/monomind/issues/428). `@huggingface/transformers`
(and with it `onnxruntime-node`, whose `postinstall` used to download 260 MB of
CUDA libraries from `api.nuget.org`, and `onnxruntime-web`, whose dependency
`protobufjs` had a no-download `postinstall`) is no longer installed with
monomind; it is installed on first use with `--ignore-scripts`, so those scripts
never run:

| Package (pulled in by) | Script | What it does |
|---|---|---|
| `better-sqlite3` (via `@monoes/monograph` and `@monoes/memory`) | `install` | `prebuild-install` fetches a prebuilt native addon from the package's GitHub releases, and compiles it with `node-gyp` when no prebuilt matches. |
| `monomind` itself | `postinstall` | Deletes macOS `._*` resource-fork files under `node_modules` (skipped on Windows). No download. |

| Install | Packages | `node_modules` | Outside `node_modules` |
|---|---|---|---|
| Before #428 | 344 | 1.23 GB | 686 MB of Chrome in `~/.cache/puppeteer` (puppeteer's postinstall) |
| After #428, embedding runtime still installed (published `@monoes/monomindcli` 2.29.0, measured) | 267 | 987 MB | nothing |
| Embedding runtime installed on first use (2.29.0 with `@huggingface/transformers` removed from its dependencies, measured) | 226 | 244 MB | about 500 MB in `~/.monomind/deps` once something embeds |
| The same, `--omit=optional` (measured) | 178 | 152 MB | nothing |

The largest entries in the published 2.29.0 install were `onnxruntime-node`
(548 MB with the CUDA libraries) and `onnxruntime-web` (141 MB); they now live
in `~/.monomind/deps`. `--omit=optional` drops the memory, hooks, routing and
MCP packages and the AI-SDK providers. The rows after #428 were measured with
a fresh `npm install` of the published tarball (the new tarball's workspace
dependencies are not published yet), not with `scripts/pack-workspace-closure.mjs`.

### Installed on first use

Four dependencies are no longer part of the install (three of them heavy). The feature that
needs one installs it the first time it runs, once per machine:

| What | Installed when | Size |
|---|---|---|
| `@huggingface/transformers`, pinned to an exact version, with onnxruntime-node and its other dependencies; model weights are not part of it and are cached in `~/.monomind/models` | The first command that embeds text: `memory store`/`search`, `doc ingest`, `monomind download-embeddings` (`init` only with `--with-embeddings` or a yes at its download prompt). Semantic routing, the code-search embedder and the reranker never install it: without it they use keyword and hash matching | about 500 MB |
| `@anthropic-ai/claude-agent-sdk`, pinned to the version monomind is tested with, and the native Claude binary it brings as a per-platform package | The first Claude org role, `agent exec --runtime claude` or `agent models --runtime claude` | about 300 MB; about 4 MB, without the binary, when an [installed Claude Code](#an-installed-claude-code) is used |
| `@puppeteer/browsers` (the downloader puppeteer itself uses), then Chrome for Testing | The first `monomind browse` command that launches a browser, or `design detect` of a URL, **only if** no Chrome, Chromium or Edge is installed. An installed browser is always used first | about 2 MB, then about 400 MB of Chrome |
| `monofence-ai`, pinned to an exact version, with file hashes checked | The first `monofence_*` MCP tool, `security defend` or org role fence that needs it | under 1 MB |
| `@opencode-ai/sdk`, pinned to an exact version, with file hashes checked and a patched `cross-spawn` | The first OpenCode org role or `agent exec --runtime opencode` | about 1 MB |

Where and how:

- Everything goes into `~/.monomind/deps/` (`$MONOMIND_HOME/deps/` when that
  is set), one directory per package and version, for example
  `~/.monomind/deps/@anthropic-ai+claude-agent-sdk@0.3.358/`. Nothing is
  installed into your project, and your `package.json` and lockfile are
  never read or written.
- npm runs `npm ci` in a staging directory there, against a lockfile that
  ships with monomind (`packages/@monomind/cli/src/utils/optional-deps-locks.ts`),
  with `--ignore-scripts`. Every package, including the dependencies of
  `@puppeteer/browsers`, is pinned by that lockfile and must match its
  integrity hash, whatever registry `~/.npmrc` points at. One fetch attempt
  with a 15-second timeout, so an offline machine fails quickly. The
  directory is moved into place only once complete, and a lock keeps two
  processes from installing the same thing at once.
- Chrome comes from `storage.googleapis.com/chrome-for-testing-public` and
  is checked by HTTPS only: Chrome for Testing publishes no checksums.
- Org roles cannot write `~/.monomind/deps`, `~/.npmrc` or `~/.config/npm`:
  they are denied to the file tools and the Claude sandbox, and the deps
  directory is read-only inside the bubblewrap mask other roles run in. A
  role that needs a missing package gets an error asking the operator to
  install it; the error names any stale installed version and says when the deps directory is read-only. Before loading anything from the deps directory, monomind also
  refuses a tree that contains a symlink on the way in (or one leading out),
  a file owned by another user, or a group- or other-writable file. The
  SDK's entry file, the Claude binary it runs, the `@huggingface/transformers` entry bundle, monofence-ai's files and the `@opencode-ai/sdk` files must also match SHA-256
  hashes that ship with monomind, taken from the registry tarballs, so a
  file planted as your own user is refused too.
- A notice on stderr says what is being installed, where, and how large it
  is. stdout is left alone, so an MCP stdio session or `agent exec`'s NDJSON
  stays clean.
- Only these packages can be installed this way, at the versions pinned in
  `packages/@monomind/cli/src/utils/optional-deps.ts`.

To pre-install the Claude runtime, run `monomind deps install` or
`monomind agent models --runtime claude` (it installs the SDK and lists models
without sending a prompt), or run the command monomind prints when
auto-install is off.

Org roles cannot write `~/.monomind/deps` (#527), so the org runtime installs
the SDK on the host before it starts a role whose runtime is claude
([#559](https://github.com/monoes/monomind/issues/559)). An OpenCode role
installs the small OpenCode SDK the same way; roles on other runtimes trigger no download. `MONOMIND_NO_AUTO_INSTALL=1` turns this host
install off too, for offline or no-network use; a role that then needs the
SDK fails with a message to run `monomind deps install`, which installs it
even with `MONOMIND_NO_AUTO_INSTALL` set, since it is an explicit request. To opt out, set
`MONOMIND_NO_AUTO_INSTALL=1`: nothing is installed, and the feature fails
with the exact command to run by hand (a plain `npm install` of the pinned
version, without the lockfile; for the OpenCode SDK, `monomind deps install opencode`), such as

```sh
npm install --prefix '/home/you/.monomind/deps/@anthropic-ai+claude-agent-sdk@0.3.358' --global=false --ignore-scripts --legacy-peer-deps --no-audit --no-fund --save-exact @anthropic-ai/claude-agent-sdk@0.3.358
```

To remove them, delete `~/.monomind/deps`.

#### An installed Claude Code

The Claude runtime runs a Claude Code that is already installed instead of
the copy bundled with the SDK, when it finds a usable one
([#522](https://github.com/monoes/monomind/issues/522)). The SDK is then
installed with `--omit=optional`: its JavaScript package only (about 4 MB),
still from the shipped lockfile. If that Claude Code later goes away, the
next run installs the full SDK over it. If it goes away while a process is
using it (an update pruned that version), that process's next Claude turn
fails with a message saying so, and the turn after that looks again.

monomind looks, in order, at `--claude-path` (if the command accepts one),
`$MONOMIND_CLAUDE_PATH`, `claude.path` in `~/.monomind/config.json` (set with
`monomind config set claude.path /absolute/path/to/claude`; project config and
`MONOMIND_CONFIG` never supply this setting), then automatic discovery:
`claude` on `PATH`, `~/.local/bin/claude` and `~/.claude/local/claude`, and
uses the first one that passes these checks. `bundled` as the value of any of
the three explicit sources skips discovery entirely and uses the SDK's
bundled binary ([#596](https://github.com/monoes/monomind/issues/596)):

- Its real path (symlinks resolved) is what runs.
- The real path must be named `claude` (`claude.exe`) or be the native
  installer's `versions/<x.y.z>`, and must not be a script (starting with
  `#!`): Claude Code 2.1.226 and later is a native binary, and a script
  would run whatever `PATH` finds. A shim that resolves to another program
  (mise's resolves to `mise`) is never run.
- Found on its own, it must be a system install: not under `$HOME`, a temp
  directory or the current directory, and the file and every directory
  above it owned by root and not writable by group or others. Org roles
  run as your user, and the bubblewrap mask leaves writable everything
  your user can write, so a binary your user owns could be replaced by a
  role and then run by the org daemon outside every sandbox. This rules
  out per-user installs such as the native installer's
  `~/.local/share/claude`, mise, nvm or Homebrew (see
  [#527](https://github.com/monoes/monomind/issues/527)). When monomind
  runs as root (a container), roles are root too and ownership proves
  nothing, so nothing is picked up on its own; set `MONOMIND_CLAUDE_PATH`.
  On Windows there are no uids to check, so nothing is picked up on its
  own there either.
- `MONOMIND_CLAUDE_PATH` is your explicit choice and is not held to the
  location rule: the file only has to be owned by you or root and not
  writable by group or others. On Windows even that is not checked (file
  ACLs are not inspected), so point it only at a file that org roles
  cannot write. When it is not a system install, monomind warns on stderr
  that org roles could replace it, and keeps it read-only for them: its
  real path is denied to the file tools and in the Claude sandbox, and
  read-only in the bubblewrap mask, where every directory between `$HOME`
  (or `/`) and the file is also pinned so none can be renamed aside. A
  role that runs with neither the sandbox nor the mask (sandbox off, or
  no bubblewrap, e.g. on macOS) is not held back, and on macOS the
  sandbox denies writes to the file but not renaming a directory above
  it. If the path fails a check, monomind says why on stderr and uses the
  SDK's bundled binary; it does not try the other locations.
  `MONOMIND_CLAUDE_PATH=bundled` always uses the bundled binary.
- Then `claude --version` runs once per process, with no shell and a
  5-second timeout. It must print `x.y.z (Claude Code)`, and the version
  must be 2.x and at least the Claude Code release the pinned SDK bundles
  (2.1.358 for SDK 0.3.358): the SDK passes that release's flags and
  control messages, which older CLIs reject.

When a Claude Code was found but not used, the install notice says which
and why.

`monomind design detect` of a URL uses the downloaded Chrome through the
monodesign detector. The monodesign skill's own scripts, run on their own,
do not install anything: without an installed browser they still need
`npm install puppeteer`.

## What's not in this table, on purpose

Monomind also makes network requests when *you* tell it to, using your own
credentials or your own explicit target — that's you directing the tool, not
the tool phoning home:

- `monomind browse <url>` drives a real browser to wherever you point it (the login-flow adapters under `packages/@monomind/cli/src/browser/adapters/` just recognize specific sites like Google/LinkedIn/X so the automation can handle their auth forms).
- Configuring an org role to run through an external AI provider (Grok, Qwen, Hermes, z.ai, Antigravity, GitHub Copilot, a self-hosted Ollama endpoint, etc.) routes that role's requests to the provider you chose, with the credentials or host you supplied.
- Distributed org coordination — a role's `endpoint.url`, `org_observe --remote`, cross-org forwarding, and the mastermind dashboard's controller connection all talk to a host and credential file **you configured** in your own org/role files, not a monomind-operated service. Locally these default to your own machine (`localhost`) and never leave it.
- A handful of commands send data to a target you supply as an argument or config value: `security redteam --target <url>` (your own endpoint, your own payloads). Same category as `browse` above — you aimed it.
- `doctor`/`init` occasionally print a plain URL as human-readable install guidance (e.g. "Install Node.js from https://nodejs.org") — that text is never fetched, only shown.
