'use strict';
// Extracted from hook-handler.cjs — receives hCtx from dispatcher.
// Handles the 'post-edit' hook event.
// See route-handler.cjs for full hCtx field documentation.

const { monomindDir } = require('../utils/setup-dir.cjs');
const path = require('path');
const fs = require('fs');
const { claimRebuildLock, meetsNodeFloor, startRebuild } = require('../utils/monograph-resolve.cjs');
const sessionSeen = require('../utils/session-seen.cjs');

module.exports = {
  handle: async function(hCtx) {
    var hookInput = hCtx.hookInput;
    var toolInput = hCtx.toolInput;
    var args = hCtx.args;
    var session = hCtx.session;
    var CWD = hCtx.CWD;

    if (session && session.metric) {
      try { session.metric('edits'); } catch (e) { /* no active session */ }
    }
    // Track recently-edited files for compact injection and pre-resolve boosting.
    try {
      var editedForRecent = hookInput.file_path || toolInput.file_path
        || process.env.TOOL_INPUT_file_path || args[0] || '';
      if (editedForRecent) hCtx._recordRecentEdit(editedForRecent);
    } catch (e) { /* non-fatal */ }
    // Increment write counter and rebuild monograph when threshold hit.
    hCtx._maybeRebuildMonograph();

    // Affected tests and importers reach the model once per file per session
    // (per subagent, which has its own context).
    var sessionId = hookInput.session_id || hookInput.sessionId;
    var seenKey = function(kind, file) {
      return (hookInput.agent_id || '') + ':' + kind + ':' + path.resolve(CWD, file);
    };
    var isNew = function(key) {
      return sessionSeen.unseen(CWD, 'edit-context', sessionId, [key]).length > 0;
    };
    var say = function(key, line) {
      hCtx.addContext(line);
      sessionSeen.remember(CWD, 'edit-context', sessionId, [key]);
    };

    // Test feedback (detection-only): when editing a source file, list tests
    // that import it so the LLM/user knows what to verify next.
    try {
      var editedFile = hookInput.file_path || toolInput.file_path
        || process.env.TOOL_INPUT_file_path || args[0] || '';
      if (editedFile && isNew(seenKey('tests', editedFile))
        && (!hCtx._isMonographDbCached || hCtx._isMonographDbCached())
        && !editedFile.match(/\.(test|spec)\./) && !editedFile.includes('__tests__')) {
        var affectedTests = hCtx._findAffectedTests(editedFile);
        if (affectedTests.length > 0) {
          say(seenKey('tests', editedFile), '[AFFECTED_TESTS] ' + affectedTests.length + ' test(s) cover ' +
            path.basename(editedFile) + ':\n  · ' + affectedTests.slice(0, 5).join('\n  · '));
        }
      }
    } catch (e) {}

    // ── Monograph Incremental Rebuild ─────────────────────────────────────
    // After every code file edit, trigger a background monograph rebuild so
    // the knowledge graph stays current. Debounced via a lock file (5s cooldown).
    try {
      var editedFile2 = (hookInput.file_path || toolInput.file_path
        || process.env.TOOL_INPUT_file_path || args[0] || '');
      var codeExts = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|cpp|c|rb|swift|php)$/i;
      if (editedFile2 && codeExts.test(editedFile2)) {
        var lockFile = path.join(monomindDir(CWD), 'graph', '.rebuild-lock');
        var COOLDOWN_MS = 5000; // 5-second debounce
        // P3-17: on a fresh project (no full `monograph build` has ever run),
        // .monomind/graph/ doesn't exist yet, and claimLock's writeFileSync
        // below throws ENOENT — caught by this try/catch and silently
        // swallowed, so the incremental rebuild (and blast-radius display)
        // never fires until some other code path happens to create the dir.
        try { fs.mkdirSync(path.dirname(lockFile), { recursive: true }); } catch (e) { /* non-fatal */ }
        // P2-22: claim the cooldown lock atomically (wx-create) instead of
        // statSync-then-writeFileSync — under real Claude Code concurrency a
        // multi-file Edit in one message fires several PostToolUse hook
        // processes near-simultaneously, and a plain read-check-write lets
        // ALL of them read the same stale lastBuild timestamp before any of
        // them writes a fresh one, so every one of them passes the cooldown
        // check and spawns its own rebuild + ua-enrich child (see the
        // 896-orphan-process incident fixed in control-start.cjs). claimLock
        // mirrors that same TOCTOU-safe stale-lock-breaking pattern.
        // #328: the rebuild child now owns the lock (its PID replaces ours)
        // and removes it when done, so a running rebuild blocks a second one
        // and a lock left by an exited process is stale after the cooldown.
        if (claimRebuildLock(lockFile, COOLDOWN_MS, 10 * 60 * 1000)) {
          var { spawn: spawnRebuild } = require('child_process');
          // Resolves @monoes/monograph to an absolute path (project, global
          // npm, npx cache) and imports it by file URL — a bare-specifier
          // import only finds a project-local install. Falls back to
          // `monomind monograph build`; with neither, it records one deduped
          // failure line instead of an ERR_MODULE_NOT_FOUND per edit.
          startRebuild(CWD, { lockPath: lockFile });

          // Option C: fire ua-enrich.mjs in background after monograph rebuild
          var uaEnrichScript = path.join(CWD, 'scripts', 'ua-enrich.mjs');
          if (fs.existsSync(uaEnrichScript)) {
            var uaChild = spawnRebuild(process.execPath, [uaEnrichScript, '--dir', CWD, '--file', editedFile2, '--db', path.join(monomindDir(CWD), 'monograph.db')], {
              detached: true, stdio: 'ignore', cwd: CWD, env: Object.assign({}, process.env, { MONOMIND_EXEC_TREE: '' }), // #366
            });
            uaChild.unref();
          }
        }
        // Show importers of the edited file so Claude sees blast radius
        try {
          var mgDbPath4 = path.join(monomindDir(CWD), 'monograph.db');
          if (meetsNodeFloor() && isNew(seenKey('impact', editedFile2))
            && (!hCtx._isMonographDbCached || hCtx._isMonographDbCached()) && fs.existsSync(mgDbPath4)) {
            var mgMod4 = null;
            var _requireMonograph4 = hCtx._requireMonograph;
            mgMod4 = _requireMonograph4 ? _requireMonograph4() : null;
            if (mgMod4 && mgMod4.openDb) {
              var db4 = mgMod4.openDb(mgDbPath4);
              try {
                // This file only: a basename match would report another index.ts.
                var absFile4 = path.resolve(CWD, editedFile2);
                var editNode4 = db4.prepare("SELECT id, name, label FROM nodes WHERE label = 'File' AND (file_path = ? OR file_path = ?) LIMIT 1")
                  .get(absFile4, path.relative(CWD, absFile4));
                if (editNode4) {
                  var editImporters4 = db4.prepare(
                    'SELECT n2.name FROM edges e JOIN nodes n2 ON n2.id = e.source_id WHERE e.target_id = ? LIMIT 8'
                  ).all(editNode4.id);
                  if (editImporters4.length > 0) {
                    say(seenKey('impact', editedFile2), '[MONOGRAPH_IMPACT] ' + editNode4.name + ' (' + editNode4.label + ') is depended on by: ' +
                      editImporters4.map(function(i) { return i.name; }).join(', '));
                  }
                }
              } finally { if (mgMod4.closeDb) mgMod4.closeDb(db4); }
            }
          }
        } catch(e) { /* non-fatal */ }
      }
    } catch (e) { /* non-fatal */ }

    // Bridge to @monoes/hooks registry — fires PostEdit hooks (observability bus, guidance provider).
    // Each hook event runs in a fresh process, so hCtx._hooksModule set by session-restore in an
    // earlier invocation is never visible here — must (re)load lazily via _ensureHooksModule().
    var _hooksModule = hCtx._hooksModule || (hCtx._ensureHooksModule ? await hCtx._ensureHooksModule() : null);
    if (_hooksModule && _hooksModule.executeHooks && _hooksModule.HookEvent) {
      try {
        var editFileBridge = hookInput.file_path || toolInput.file_path
          || process.env.TOOL_INPUT_file_path || args[0] || '';
        // Must be awaited (bounded by runWithTimeout, 1500ms) — hook-handler.cjs's
        // main().finally(() => process.exit(...)) reaps any unawaited fire-and-forget
        // promise before it does real I/O. See session-restore-handler.cjs's
        // SessionStart bridge for the reference pattern this mirrors.
        await hCtx.runWithTimeout(function() {
          return _hooksModule.executeHooks(_hooksModule.HookEvent.PostEdit, {
            file: { path: editFileBridge, operation: 'modify' },
            duration: 0,
          }, { continueOnError: true, timeout: 1500 });
        }, '@monoes/hooks.PostEdit');
      } catch (e) { /* non-fatal */ }
    }
  }
};
