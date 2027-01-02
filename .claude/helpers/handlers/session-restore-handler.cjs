'use strict';
// Extracted from hook-handler.cjs — handles 'session-restore' hook event.
// Receives hCtx from dispatcher. See route-handler.cjs for hCtx field docs.

const { claudeDir, isSetupProject, monomindDir } = require('../utils/setup-dir.cjs');
const { isOffline } = require('../utils/offline.cjs');
const path = require('path');
const fs = require('fs');
const { injectGodNodesContext } = require('../utils/monograph.cjs');
const sessionSeen = require('../utils/session-seen.cjs');

// QUIET gate — when MONOMIND_HOOK_QUIET=1, suppress ALL session-restore stdout.
// Session-start output gets cached by Claude Code and re-read on every subsequent
// message, so even small per-session injections compound into major token costs.
var _QUIET = String(process.env.MONOMIND_HOOK_QUIET || '').toLowerCase() === '1';
function log() { if (!_QUIET) console.log.apply(console, arguments); }

// Run by the detached refresher as `node -e`; argv: [bin, cacheFile, cwd].
// Writes the scan to the cache via temp file + rename, so a reader never
// sees a partial file and a failed scan leaves the old cache in place.
var AGENT_SCAN_SCRIPT = [
  "var cp = require('child_process'), fs = require('fs');",
  'var bin = process.argv[1], file = process.argv[2];',
  "var out = cp.execFileSync(bin, ['agent', 'scan', '--json'], { cwd: process.argv[3], timeout: 120000,",
  "  encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], shell: process.platform === 'win32', windowsHide: true });",
  'var scan = JSON.parse(out);',
  'if (!scan || !Array.isArray(scan.agents)) process.exit(1);',
  "var tmp = file + '.' + process.pid + '.tmp';",
  "fs.writeFileSync(tmp, JSON.stringify(scan), 'utf-8');",
  'fs.renameSync(tmp, file);',
].join('\n');

// Start `monomind agent scan --json` detached and unref'd, its output going to
// the runtimes cache. A "tried at" marker, written before the spawn (fail
// closed), keeps a scan that keeps failing to one attempt an hour.
function refreshAgentRuntimesInBackground(root, rtFile) {
  var markerFile = path.join(monomindDir(root), 'agent-runtimes-scan.json');
  try {
    if (Date.now() - (JSON.parse(fs.readFileSync(markerFile, 'utf-8')).ts || 0) < 3600000) return;
  } catch (_) { /* no marker yet */ }
  var bin = require('../utils/monograph-resolve.cjs').findMonomindBin(root);
  if (!bin) return;
  try {
    fs.mkdirSync(path.dirname(markerFile), { recursive: true });
    fs.writeFileSync(markerFile, JSON.stringify({ ts: Date.now() }), 'utf-8');
  } catch (_) { return; }
  var child = require('child_process').spawn(process.execPath, ['-e', AGENT_SCAN_SCRIPT, bin, rtFile, root], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    env: Object.assign({}, process.env, { MONOMIND_EXEC_TREE: '' }),
    windowsHide: true,
  });
  child.on('error', function() { /* node unavailable — retried within the hour */ });
  child.unref();
}

module.exports = {
  knowledgeIngestCommand: function(root, pathEnv) {
    return require('./knowledge-reindex.cjs').knowledgeIngestCommand(root, pathEnv);
  },
  handleRestore: async function(hCtx) {
    var hookInput = hCtx.hookInput;
    var session = hCtx.session;
    var CWD = hCtx.CWD;
    var helpersDir = hCtx.helpersDir;
    var runWithTimeout = hCtx.runWithTimeout;
    var _autoIndexKnowledge = hCtx._autoIndexKnowledge;
    var _buildKnowledgeSearchFn = hCtx._buildKnowledgeSearchFn;
    var getMonographSuggestions = hCtx.getMonographSuggestions;

    try { require('../utils/node-record.cjs').refreshNodeRecord(CWD); } catch (e) { /* non-fatal */ }

    // Compaction summarised away what was injected: allow it to be sent again.
    // The rest of this handler's text is printed again on every SessionStart.
    if (hookInput.source === 'compact') {
      var compacted = hookInput.session_id || hookInput.sessionId;
      sessionSeen.forget(CWD, 'second-brain', compacted);
      sessionSeen.forget(CWD, 'edit-context', compacted);
    }

    // Session restore / start
    try {
      if (session) {
        var existing = session.restore && session.restore();
        if (!existing) {
          session.start && session.start();
        }
      } else {
        log('[OK] Session restored: session-' + Date.now());
      }
    } catch (e) { log('[WARN] Session restore failed: ' + e.message); }

    // Run from the Claude Code plugin in a project without copied helpers
    // (`init --as-plugin`): the plugin is the install, so nothing below may
    // copy helpers or a skill registry into the project's .claude/.
    var _isPluginOnly = fs.existsSync(path.join(helpersDir, '..', '.claude-plugin', 'plugin.json')) &&
      !fs.existsSync(path.join(claudeDir(CWD), 'helpers', 'hook-handler.cjs'));

    // Keep skill-registry.json (the skill catalog routing and Jev read) in
    // step with .claude/skills: rebuilt when missing or older than any skill.
    try { if (!_isPluginOnly) require('./pick-core.cjs').ensureSkillRegistryFresh(CWD); } catch (e) { /* non-fatal */ }
    // Same for .monomind/registry.json (the agent catalog): rebuilt when an
    // agent in .claude/agents or ~/.claude/agents is newer.
    try { require('./pick-core.cjs').ensureAgentRegistryFresh(CWD); } catch (e) { /* non-fatal */ }

    // ── Non-blocking security scan via @monoes/hooks worker ─────────────
    // The hooks package ships a security worker (worker-security.ts) that scans
    // for hardcoded secrets and vulnerability patterns. We run it at session
    // start as a fire-and-forget check — failures are silently ignored since
    // the package may not be installed or built.
    try {
      var hooksWorkersMod = require('@monoes/hooks/dist/workers/worker-security.js');
      var _createSecurityWorker = hooksWorkersMod.createSecurityWorker;
      if (typeof _createSecurityWorker === 'function') {
        var _securityScan = _createSecurityWorker(CWD);
        // Fire-and-forget: do not await — must not delay session restore
        Promise.resolve(_securityScan()).catch(function() {});
      }
    } catch (e) { /* @monoes/hooks not available or not built — skip */ }

    // Stale helper self-heal — silently refresh project helpers that drift from
    // the bundled npm copy, so a `npm i -g monomind@latest` (or npx picking up a
    // new version) takes effect on the very next session instead of requiring a
    // manual `doctor --fix` / `init upgrade`. A helper the user wrote or edited
    // is never replaced (utils/helper-ownership.cjs, #911). Skip when running inside the
    // monomind dev repo itself: local helpers ARE the source of truth there, so
    // any diff vs. the npm global install is expected (and would self-clobber
    // in-progress edits).
    try {
      // Walk up from CWD, not just check CWD directly — Claude Code can be opened
      // with CWD set to any subdirectory of the monorepo (e.g. packages/@monomind/cli
      // itself, or a nested package), where a bare CWD-only check would miss the
      // monorepo root and wrongly treat the dev repo as a regular consumer project,
      // letting the heal logic below silently overwrite the actual dev-repo SOURCE
      // helpers (the root .claude/helpers/*) with a stale published version
      // pulled from node_modules/global npm. Known by tracked files only:
      // packages/@monomind/cli/.claude is generated and gitignored, so a fresh
      // clone or a new worktree has not got it before the first build/sync.
      var _isDevRepo = (function() {
        var dir = CWD;
        for (var _d = 0; _d < 6; _d++) {
          var _cliPkg = null;
          try { _cliPkg = JSON.parse(fs.readFileSync(path.join(dir, 'packages', '@monomind', 'cli', 'package.json'), 'utf-8')); } catch (_) {}
          if (_cliPkg && _cliPkg.name === '@monoes/monomindcli' &&
              fs.existsSync(path.join(dir, 'scripts', 'sync-claude-trees.mjs'))) {
            return true;
          }
          var _parent = path.dirname(dir);
          if (_parent === dir) break;
          dir = _parent;
        }
        return false;
      })();
      // With `init --setup-dir` (#868) the helpers are outside the project and are
      // refreshed by running that command again; the heal would write them into it.
      if (!_isDevRepo && !_isPluginOnly && !isSetupProject(CWD)) {
        function _findBundledHelpers() {
          var helperPaths = [
            path.join(helpersDir),
            path.join(CWD, 'node_modules', 'monomind', '.claude', 'helpers'),
            path.join(CWD, 'node_modules', '@monoes', 'monomindcli', '.claude', 'helpers'),
          ];
          try {
            // Cached for 24 h (#415): a bare `npm root -g` costs about 60 ms per session start.
            var globalRoot = require('../utils/monograph-resolve.cjs').npmGlobalRoot();
            if (globalRoot) {
              helperPaths.push(path.join(globalRoot, 'monomind', '.claude', 'helpers'));
              helperPaths.push(path.join(globalRoot, '@monoes', 'monomindcli', '.claude', 'helpers'));
            }
          } catch (_) {}
          for (var i = 0; i < helperPaths.length; i++) {
            if (fs.existsSync(path.join(helperPaths[i], 'hook-handler.cjs')) &&
                helperPaths[i] !== path.join(claudeDir(CWD), 'helpers')) {
              return helperPaths[i];
            }
          }
          return null;
        }

        var bundledDir = _findBundledHelpers();
        if (bundledDir) {
          // Top-level critical files — mirrors executor.ts's `criticalHelpers` list.
          var helpersToCheck = ['hook-handler.cjs', 'statusline.cjs', 'monograph-freshen.cjs', 'control-start.cjs', 'dashboard-post.cjs', 'build-skill-registry.cjs', 'agent-registry.cjs', 'org-skill-index.cjs', 'jev-picker.cjs', 'jev-providers.cjs', 'jev-openai.cjs', 'jev-anthropic.cjs', 'jev-hf.cjs', 'jev-catalog.cjs', 'redact-secrets.cjs', 'pick-rank.cjs', 'pick-stats.cjs'];
          var names = helpersToCheck.slice();
          // handlers/ and utils/ subdirectories — where most real hook-behavior
          // fixes actually live (capture-handler.cjs, gates-handler.cjs, etc.).
          var subdirs = ['handlers', 'utils'];
          for (var si = 0; si < subdirs.length; si++) {
            var bundledSub = path.join(bundledDir, subdirs[si]);
            if (!fs.existsSync(bundledSub)) continue;
            var files;
            try { files = fs.readdirSync(bundledSub).filter(function(f) { return !f.startsWith('._') && !fs.statSync(path.join(bundledSub, f)).isDirectory(); }); }
            catch (_) { files = []; }
            for (var fi = 0; fi < files.length; fi++) names.push(subdirs[si] + '/' + files[fi]);
          }
          // Missing ownership module (partial install): the require throws and
          // nothing is overwritten; `doctor --fix` below restores it.
          try {
            var synced = require('../utils/helper-ownership.cjs').syncHelpers(CWD, bundledDir, names);
            if (synced.newer) {
              log('[STALE_HELPERS] Not refreshed: the installed monomind (' + synced.newer.bundled + ') is older than ' + synced.newer.project + ', which wrote these helpers. Update it: npm install -g monomind@latest');
            }
            if (synced.written.length > 0) {
              log('[STALE_HELPERS] Refreshed ' + synced.written.length + ' helper(s) from bundled version: ' + synced.written.join(', '));
            }
            if (synced.kept.length > 0) {
              log('[STALE_HELPERS] Kept ' + synced.kept.length + ' helper(s) you edited; the new version of each is beside it as <file>.monomind-new: ' + synced.kept.join(', '));
            }
          } catch (_) {}
        }

        // Fallback for pure `npx monomind@<version> ...` usage — the local scan above
        // only finds a bundled copy via node_modules or a global npm install, while
        // an `npx` run caches under a hashed, non-predictable ~/.npm/_npx/<hash>/
        // dir. So let npx resolve it: `doctor --fix` reuses the exact same
        // bundled-package resolution that `init upgrade` uses. It runs the release
        // that wrote these helpers (.monomind/helpers-version.json), never `latest`:
        // opening a session must not install a release the user did not choose.
        // With no exact version recorded it does nothing; `init upgrade` or
        // `doctor --fix` records one. Rate-limited to once per 6h (mirrors the metrics-worker
        // staleness gate below) and fully non-blocking: spawned detached+unref with
        // stdio ignored, session start never waits on it, and a fresh session or
        // hook a few seconds later just picks up whatever it left behind.
        try {
          var _healCheckPath = path.join(monomindDir(CWD), 'helpers-heal-check.json');
          var _lastHealCheck = 0;
          try { _lastHealCheck = JSON.parse(fs.readFileSync(_healCheckPath, 'utf-8')).ts || 0; } catch (_) {}
          var HEAL_CHECK_STALE_MS = 6 * 60 * 60 * 1000; // 6 hours
          var _healVersion = '';
          try { _healVersion = JSON.parse(fs.readFileSync(path.join(monomindDir(CWD), 'helpers-version.json'), 'utf-8')).version; } catch (_) {}
          // Strict: on Windows this reaches a shell.
          var _healPinned = typeof _healVersion === 'string' && /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(_healVersion);
          if (!isOffline({ cwd: CWD }) && _healPinned && Date.now() - _lastHealCheck > HEAL_CHECK_STALE_MS) {
            // Write the rate-limit marker BEFORE spawning, and only spawn if the
            // write actually succeeded (fail closed) — otherwise a persistently
            // unwritable marker (disk quota, permissions) would make this branch
            // re-fire on every single session-restore instead of once per 6h,
            // since `Date.now() - 0 > HEAL_CHECK_STALE_MS` stays true forever.
            var _markerWritten = false;
            try {
              fs.mkdirSync(path.dirname(_healCheckPath), { recursive: true });
              fs.writeFileSync(_healCheckPath, JSON.stringify({ ts: Date.now() }), 'utf-8');
              _markerWritten = true;
            } catch (_) {}
            if (_markerWritten) {
              var _spawn = require('child_process').spawn;
              // shell:true is required on Windows to invoke npx.cmd via spawn()
              // without an explicit .cmd extension; harmless on macOS/Linux.
              var _child = _spawn('npx', ['-y', 'monomind@' + _healVersion, 'doctor', '--fix', '--component', 'helpers'], {
                cwd: CWD,
                detached: true,
                stdio: 'ignore',
                // #366: setup, not agent work — leave any agent exec turn's tree.
                env: Object.assign({}, process.env, { MONOMIND_EXEC_TREE: '' }),
                shell: process.platform === 'win32',
                windowsHide: true,
              });
              _child.on('error', function() {}); // offline / npx unavailable — silently skip
              _child.unref();
            }
          }
        } catch (e) { /* non-fatal — background self-heal is best-effort */ }
      }
    } catch (e) { /* non-fatal */ }

    // Migrate: remove legacy MONOMIND_GRAPH_GATE=off from settings.json.
    // The graph gate is now on by default — monograph_query/suggest must be
    // called before grep/Glob/Grep once per session. Existing installs that
    // ran `monomind init` before this change have the env var baked in; this
    // removes it so the gate activates on next session.
    var settingsPath = path.join(claudeDir(CWD), 'settings.json');
    var MAX_SETTINGS = 256 * 1024; // 256 KiB
    var settingsData = null;
    try {
      if (fs.existsSync(settingsPath) && (function() { try { return fs.statSync(settingsPath).size <= MAX_SETTINGS; } catch(_) { return false; } }())) {
        settingsData = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
        if (settingsData.env && settingsData.env.MONOMIND_GRAPH_GATE === 'off') {
          delete settingsData.env.MONOMIND_GRAPH_GATE;
          var tmpSettings = settingsPath + '.' + process.pid + '.tmp';
          fs.writeFileSync(tmpSettings, JSON.stringify(settingsData, null, 2) + '\n');
          fs.renameSync(tmpSettings, settingsPath);
          log('[MIGRATE] Removed MONOMIND_GRAPH_GATE=off — graph gate now enforced by default');
        }
      }
    } catch (e) { /* non-fatal — migration is best-effort */ }

    // Bridge to @monoes/hooks compiled workers (GAP-001).
    // Uses the shared hCtx._ensureHooksModule() (defined in hook-handler.cjs) so worker
    // registration happens exactly once per process instead of being duplicated here —
    // every other bridging handler (agent-start, pre-task, post-task, post-edit,
    // session-end) calls the same lazy loader since each hook event is its own process.
    try {
      var hooksModule = hCtx._ensureHooksModule ? await hCtx._ensureHooksModule() : await import('@monoes/hooks');
      if (hooksModule) {
        hCtx._hooksModule = hooksModule;

        // Gate enforcement lives entirely in gates-handler.cjs (its own regex
        // table, run on every PreToolUse). The @monomind/guidance package that
        // used to compile gate configs here was removed.

        // Fire SessionStart event so observability bus and other SessionStart hooks activate
        if (hooksModule.executeHooks && hooksModule.HookEvent) {
          try {
            await runWithTimeout(function() {
              return hooksModule.executeHooks(hooksModule.HookEvent.SessionStart, {
                session: {
                  id: String(hookInput.sessionId || hookInput.session_id || ''),
                  startedAt: new Date(),
                },
              }, { continueOnError: true, timeout: 1500 });
            }, '@monoes/hooks.SessionStart');
          } catch (e2) { /* non-fatal */ }
        }
      }
    } catch (e) { /* @monoes/hooks not compiled yet — skip */ }

    // Refresh worker metrics once per session start — the statusline
    // (.claude/helpers/statusline.cjs) reads .monomind/metrics/ddd-progress.json,
    // route-handler.cjs and doctor read codebase-map/security-audit/performance/
    // consolidation.json; the @monoes/hooks workers are never otherwise
    // scheduled on the live hook path (the worker daemon that used to produce
    // these files was deleted).
    //
    // Staleness gating keeps session start fast: the metrics-producing workers
    // only run when their output file is missing or older than 6 hours (ddd is
    // refreshed every session, as before). Each run is capped by runWithTimeout
    // (1.5s) — on timeout the awaiting stops but the worker keeps running and
    // flushes atomically via tmp+rename, so a slow worker never blocks session
    // start and never leaves a partial file.
    try {
      var _metricsDir = path.join(monomindDir(CWD), 'metrics');
      fs.mkdirSync(_metricsDir, { recursive: true });
      var STALE_MS = 6 * 60 * 60 * 1000; // 6 hours
      var _isStale = function(outFile) {
        try {
          var st = fs.statSync(path.join(_metricsDir, outFile));
          return (Date.now() - st.mtimeMs) > STALE_MS;
        } catch (e) { return true; } // missing → run
      };
      var _hooksWorkers = [
        { factory: 'createDDDWorker',         file: 'worker-ddd.js',         out: 'ddd-progress.json',    always: true },
        { factory: 'createMapWorker',         file: 'worker-map.js',         out: 'codebase-map.json' },
        { factory: 'createAuditWorker',       file: 'worker-audit.js',       out: 'security-audit.json' },
        { factory: 'createConsolidateWorker', file: 'worker-consolidate.js', out: 'consolidation.json' },
      ];
      var _hooksDistDir = path.join(CWD, 'packages', '@monomind', 'hooks', 'dist', 'workers');
      for (var wi = 0; wi < _hooksWorkers.length; wi++) {
        var _w = _hooksWorkers[wi];
        if (!_w.always && !_isStale(_w.out)) continue;
        try {
          var _create = (hooksModule && typeof hooksModule[_w.factory] === 'function')
            ? hooksModule[_w.factory] : null;
          if (!_create) {
            // Dev-repo fallback: bare '@monoes/hooks' does not resolve from .claude/helpers
            // in the monorepo (pnpm workspace link lives under packages/@monomind/cli), so
            // import the compiled worker directly by path.
            var _wDist = path.join(_hooksDistDir, _w.file);
            if (fs.existsSync(_wDist)) {
              var _wMod = await import('file://' + _wDist);
              if (_wMod && typeof _wMod[_w.factory] === 'function') _create = _wMod[_w.factory];
            }
          }
          if (_create) {
            var _wRun = _create(CWD);
            // runWithTimeout caps each at 1.5s so a slow worker can never block session start.
            await runWithTimeout(function() { return _wRun(); }, '@monoes/hooks.' + _w.factory);
          }
        } catch (e) { /* non-fatal — worker unavailable */ }
      }
    } catch (e) { /* non-fatal — hooks workers unavailable */ }

    // AgentKnowledgeBase — auto-index project sources on session restore.
    // (The read-only KnowledgeRetriever preload was removed: its return value was
    // unused and had no side effects, saving ~55ms per session start.)
    try {
      var knowledgeDir = path.join(monomindDir(CWD), 'knowledge');
      var indexed = _autoIndexKnowledge(knowledgeDir);
      if (indexed > 0) {
        log('[KNOWLEDGE_INDEXED] ' + indexed + ' chunks written from project sources');
      }
    } catch (e) { /* non-fatal */ }

    // Second Brain continuous ingestion — see handlers/knowledge-reindex.cjs.
    try {
      require('./knowledge-reindex.cjs').reindexKnowledge(CWD, log);
    } catch (e) { /* non-fatal — reindex must never block session start */ }

    // Monograph Context Injection — delegates to shared helper in utils/monograph.cjs.
    injectGodNodesContext(CWD);

    // SharedInstructions — auto-load .agents/shared_instructions.md (hard limit: 1500 chars).
    // Skip at normal startup ONLY when a host-loaded instruction file (CLAUDE.md /
    // .claude/CLAUDE.md) already contains the same text or @-imports it. Always
    // restore after compaction (source === 'compact').
    var SI_CHAR_LIMIT = 1500;
    var applySharedInstrLimit = function(content, source) {
      if (content.length > SI_CHAR_LIMIT) {
        console.warn('[SHARED_INSTRUCTIONS_OVERLIMIT] ' + content.length + ' chars exceeds limit of ' + SI_CHAR_LIMIT +
          ' — truncating. Edit ' + source + ' to stay under limit.');
        return content.slice(0, SI_CHAR_LIMIT) + '\n… [truncated — file exceeds ' + SI_CHAR_LIMIT + ' char limit]';
      }
      return content;
    };
    var normalizeInstr = function(text) {
      return String(text || '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\r\n/g, '\n')
        .replace(/\s+/g, ' ')
        .trim();
    };
    var isAlreadyInHostInstructions = function(sharedText) {
      if (hookInput && hookInput.source === 'compact') return false;
      var needle = normalizeInstr(sharedText);
      if (!needle) return true;
      var hostFiles = [path.join(CWD, 'CLAUDE.md'), path.join(claudeDir(CWD), 'CLAUDE.md')];
      for (var hi = 0; hi < hostFiles.length; hi++) {
        try {
          if (!fs.existsSync(hostFiles[hi])) continue;
          var raw = fs.readFileSync(hostFiles[hi], 'utf-8');
          if (/@(?:\.\/)?\.agents\/shared_instructions\.md\b/.test(raw)) return true;
          if (normalizeInstr(raw).indexOf(needle) !== -1) return true;
        } catch (_) {}
      }
      return false;
    };
    // When CLAUDE.md already carries the monomind-managed rules block, strip
    // the auto-generated monomind-block from shared_instructions.md so
    // SessionStart does not repeat those rules, while preserving any custom
    // project rules authored outside the managed markers.
    var stripManagedSharedBlock = function(sharedText) {
      if (hookInput && hookInput.source === 'compact') return sharedText;
      var hostFiles = [path.join(CWD, 'CLAUDE.md'), path.join(claudeDir(CWD), 'CLAUDE.md')];
      var hasManagedClaudeMd = false;
      for (var hi = 0; hi < hostFiles.length; hi++) {
        try {
          if (fs.existsSync(hostFiles[hi]) &&
              fs.readFileSync(hostFiles[hi], 'utf-8').indexOf('<!-- monomind-block:claude-md -->') !== -1) {
            hasManagedClaudeMd = true;
            break;
          }
        } catch (_) {}
      }
      if (!hasManagedClaudeMd) return sharedText;
      return String(sharedText || '').replace(
        /<!--\s*monomind-block:shared-instructions\s*-->[\s\S]*?<!--\s*\/monomind-block:shared-instructions\s*-->/g,
        ''
      ).trim();
    };
    try {
      var siMod = await import('file://' + path.join(CWD, 'packages/@monomind/cli/dist/src/agents/shared-instructions-loader.js'));
      var loader = siMod.sharedInstructionsLoader || (siMod.SharedInstructionsLoader ? new siMod.SharedInstructionsLoader() : null);
      if (loader) {
        var sharedInstr = stripManagedSharedBlock(loader.getSharedInstructions(CWD));
        if (sharedInstr && !isAlreadyInHostInstructions(sharedInstr)) {
          var sharedInstrSafe = applySharedInstrLimit(sharedInstr, '.agents/shared_instructions.md');
          log('[SHARED_INSTRUCTIONS] Loaded ' + sharedInstrSafe.length + ' chars from .agents/shared_instructions.md');
          // Content injection — NOT gated by QUIET. This is the only path for
          // shared agent instructions to reach the LLM (no MCP tool exposes it).
          console.log(sharedInstrSafe);
        }
      }
    } catch (e) {
      try {
        var siPath = path.join(CWD, '.agents', 'shared_instructions.md');
        if (fs.existsSync(siPath)) {
          var siContent = stripManagedSharedBlock(fs.readFileSync(siPath, 'utf-8'));
          if (siContent && !isAlreadyInHostInstructions(siContent)) {
            var siContentSafe = applySharedInstrLimit(siContent, siPath);
            log('[SHARED_INSTRUCTIONS] Loaded ' + siContentSafe.length + ' chars from .agents/shared_instructions.md');
            // Content injection — NOT gated by QUIET (see above).
            console.log(siContentSafe);
          }
        }
      } catch (e2) { /* non-fatal */ }
    }

    // One-time semantic memory setup hint when the local embedding model is
    // missing (no auto-download). Not quiet-gated because init defaults
    // MONOMIND_HOOK_QUIET=1 and the marker ensures it prints at most once.
    try {
      var memSetupHint = require('../utils/embedding-setup-hint.cjs').semanticMemorySetupHint(CWD, {
        helpersDir: helpersDir,
        source: hookInput && hookInput.source,
      });
      if (memSetupHint) console.log(memSetupHint);
    } catch (e) { /* non-fatal */ }

    // Portable cross-host core memory block (.monomind/memory/core.md, strictly capped at 2048 B).
    // Not gated by QUIET: this is the shared cross-host project memory injected at SessionStart.
    try {
      var CORE_MEM_MAX_BYTES = 2048;
      var coreMemPath = path.join(monomindDir(CWD), 'memory', 'core.md');
      if (fs.existsSync(coreMemPath) && !fs.lstatSync(coreMemPath).isSymbolicLink()) {
        var coreBuf = fs.readFileSync(coreMemPath);
        if (coreBuf.length > 0) {
          var coreTruncated = coreBuf.length > CORE_MEM_MAX_BYTES;
          var coreSlice = coreBuf;
          if (coreTruncated) {
            var end = CORE_MEM_MAX_BYTES;
            while (end > 0 && (coreBuf[end] & 0xc0) === 0x80) end--;
            coreSlice = coreBuf.subarray(0, end);
            console.warn('[CORE_MEMORY_OVERLIMIT] .monomind/memory/core.md is ' + coreBuf.length +
              ' bytes (cap ' + CORE_MEM_MAX_BYTES + ' B) — truncating. Edit via memory_core_patch.');
          }
          var coreText = coreSlice.toString('utf8');
          if (coreText.trim().length > 0) {
            console.log('[CORE_MEMORY] Cross-host project memory (.monomind/memory/core.md, ' +
              coreSlice.length + '/' + CORE_MEM_MAX_BYTES + ' B — edit via memory_core_patch):\n' +
              coreText + (coreTruncated ? '\n… [truncated to 2048 bytes]' : ''));
          }
        }
      }
    } catch (e) { /* non-fatal */ }

    // Periodic Update Check (once per day). Skipped in offline mode.
    try {
      var updateCheckFile = path.join(monomindDir(CWD), 'last-update-check.json');
      var shouldCheck = !isOffline({ cwd: CWD });
      if (shouldCheck && fs.existsSync(updateCheckFile)) {
        var lastCheck = JSON.parse(fs.readFileSync(updateCheckFile, 'utf-8'));
        var hoursSince = (Date.now() - new Date(lastCheck.timestamp).getTime()) / (1000 * 60 * 60);
        if (hoursSince < 24) shouldCheck = false;
      }
      if (shouldCheck) {
        fs.mkdirSync(monomindDir(CWD), { recursive: true });
        fs.writeFileSync(updateCheckFile, JSON.stringify({ timestamp: new Date().toISOString() }), 'utf-8');
        try {
          var localPkg = path.join(CWD, 'packages/@monomind/cli/package.json');
          var MAX_PKG = 64 * 1024; // 64 KiB
          if (fs.existsSync(localPkg) && (function() { try { return fs.statSync(localPkg).size <= MAX_PKG; } catch(_) { return false; } }())) {
            var localVer = JSON.parse(fs.readFileSync(localPkg, 'utf-8')).version;
            if (localVer) {
              var spawnFn = require('child_process').spawn;
              var child = spawnFn('npm', ['view', '@monomind/cli', 'version'], {
                stdio: ['ignore', 'pipe', 'ignore'],
                shell: false,
              });
              child.on('error', function() {});
              var out = '';
              child.stdout.on('data', function(d) { if (out.length < 256) out += d; });
              child.on('close', function() {
                var current = out.trim().slice(0, 64);
                var pendingUpdatePath = path.join(monomindDir(CWD), 'pending-update.json');
                if (current && current !== localVer) {
                  try {
                    fs.writeFileSync(
                      pendingUpdatePath,
                      JSON.stringify({ from: localVer, to: current, checkedAt: new Date().toISOString() }),
                      'utf-8'
                    );
                  } catch (e2) {}
                } else if (current) {
                  try { fs.unlinkSync(pendingUpdatePath); } catch (e2) {}
                }
              });
              child.unref();
            }
          }
        } catch (e) { /* npm not available */ }
      }
      try {
        var pendingUpdate = path.join(monomindDir(CWD), 'pending-update.json');
        var MAX_UPD = 4096; // 4 KiB
        if (fs.existsSync(pendingUpdate) && (function() { try { return fs.statSync(pendingUpdate).size <= MAX_UPD; } catch(_) { return false; } }())) {
          var upd = JSON.parse(fs.readFileSync(pendingUpdate, 'utf-8'));
          if (upd && upd.from && upd.to && upd.from !== upd.to) {
            log('[UPDATE_AVAILABLE] @monomind/cli ' + upd.from + ' → ' + upd.to + ' (run: npx monomind update)');
          }
        }
      } catch (e) {}
    } catch (e) { /* non-fatal */ }

    // Token Usage — inject daily/monthly cost summary.
    try {
      var tokenTracker = require(path.join(helpersDir, 'token-tracker.cjs'));
      var tokenSummary = tokenTracker.quickSummary();
      if (tokenSummary) {
        if (String(process.env.MONOMIND_HOOK_QUIET || '') !== '1') log(tokenSummary);
      }
      try {
        var tokenData = tokenTracker.quickSummaryData();
        if (tokenData) {
          var metricsDir = path.join(monomindDir(CWD), 'metrics');
          if (!fs.existsSync(metricsDir)) fs.mkdirSync(metricsDir, { recursive: true });
          tokenData.cachedAt = new Date().toISOString();
          fs.writeFileSync(path.join(metricsDir, 'token-summary.json'), JSON.stringify(tokenData), 'utf-8');
        }
      } catch (_) { /* ignore cache write failure */ }
    } catch (e) { /* non-fatal — token tracker not available */ }

    // Registry count ([REGISTRY]) dropped — pure noise for the model.

    // Agent runtimes — one line naming the coding-agent CLIs installed here
    // (from `monomind agent scan --json`, cached a day in
    // .monomind/agent-runtimes.json) so the model knows what it can hand work to.
    // Never scanned inline: the scan can outlast the hook, so a missing or
    // expired cache is refreshed in the background for the next session, and
    // an expired one is still printed now (#676).
    try {
      var rtFile = path.join(monomindDir(CWD), 'agent-runtimes.json');
      var rtScan = null;
      var rtFresh = false;
      try {
        rtScan = JSON.parse(fs.readFileSync(rtFile, 'utf-8'));
        rtFresh = Date.now() - fs.statSync(rtFile).mtimeMs < 86400000;
      } catch (_) { /* no usable cache */ }
      if (!rtFresh) refreshAgentRuntimesInBackground(CWD, rtFile);
      var rtIds = ((rtScan && rtScan.agents) || [])
        .filter(function(a) { return a.installed && a.execution_supported; })
        .map(function(a) {
          var bn = a.binary ? path.basename(a.binary) : '';
          return bn && bn !== a.id ? a.id + ' (' + bn + ')' : a.id;
        });
      if (rtIds.length > 0) {
        // Not quiet-gated: the instructions tell the model to use this line.
        console.log('[AGENT_RUNTIMES] ' + rtIds.join(', ') + ' — delegate a turn: monomind agent exec --runtime <id> --prompt "..."; org roles use these as their runtime');
      }
    } catch (e) { /* non-fatal — scan unavailable or timed out */ }

    // Monomind Control UI Status — only probe when a daemon.pid file exists,
    // meaning the daemon was intentionally started in this project. This avoids
    // printing "[CONTROL_UI] offline" noise on every session in projects that
    // never run the daemon.  The broader "monomind.config.json" check is dropped
    // because that file is present in the dev repo itself and in any initialized
    // project, making the old condition nearly always true.
    var _controlUiShouldProbe = fs.existsSync(path.join(monomindDir(CWD), 'daemon.pid'));
    if (_controlUiShouldProbe) {
      try {
        var http = require('http');
        var controlPort = 4242;
        var req = http.get('http://localhost:' + controlPort + '/', function(res) {
          if (res.statusCode === 200) {
            log('[CONTROL_UI] UP — http://localhost:' + controlPort);
          }
          res.resume();
        });
        req.on('error', function() {
          // Only warn when daemon was previously running (pid file exists but server is gone)
          log('[CONTROL_UI] offline — restart with: npx monomind mcp start');
        });
        req.setTimeout(800, function() { req.destroy(); });
      } catch (e) { /* non-fatal */ }
    }

  },
};
