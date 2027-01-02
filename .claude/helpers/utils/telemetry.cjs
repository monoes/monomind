'use strict';
// Extracted from hook-handler.cjs — session-scoped telemetry helpers.
// All functions are stateless and read/write .monomind/metrics/*.json files.

const { monomindDir } = require('./setup-dir.cjs');
const path = require('path');
const fs = require('fs');
const { atomicWriteFileSync, withLock, appendJsonlWithRotation } = require('./fs-helpers.cjs');

const CWD = process.env.CLAUDE_PROJECT_DIR || process.cwd();

function _recordRecentEdit(filePath) {
  if (!filePath) return;
  try {
    var storedPath = filePath;
    var f = path.join(monomindDir(CWD), 'metrics', 'recent-edits.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    var d = { edits: [] };
    try { d = JSON.parse(fs.readFileSync(f, 'utf-8')); } catch (_) {}
    if (!Array.isArray(d.edits)) d.edits = [];
    d.edits = d.edits.filter(function(e) { return e.file !== storedPath; });
    d.edits.unshift({ file: storedPath, editedAt: Date.now() });
    if (d.edits.length > 10) d.edits = d.edits.slice(0, 10);
    // P2-21: tmp+rename so a concurrent reader of recent-edits.json (fired by
    // another PostToolUse hook process in the same batched Edit) never sees a
    // partially-written file. Last-writer-wins on the merge itself is
    // acceptable here — losing one recent-edit entry is low-stakes.
    atomicWriteFileSync(f, JSON.stringify(d));
  } catch (e) { /* non-fatal */ }
}

function _getRecentEdits() {
  try {
    var f = path.join(monomindDir(CWD), 'metrics', 'recent-edits.json');
    if (!fs.existsSync(f)) return [];
    var d = JSON.parse(fs.readFileSync(f, 'utf-8'));
    if (!Array.isArray(d.edits)) return [];
    var cutoff = Date.now() - 2 * 60 * 60 * 1000;
    return d.edits.filter(function(e) { return e.editedAt > cutoff; });
  } catch (e) { return []; }
}

function _recordToolCall(signature) {
  try {
    var f = path.join(monomindDir(CWD), 'metrics', 'tool-calls.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    var d = {};
    try { d = JSON.parse(fs.readFileSync(f, 'utf-8')); } catch (_) {}
    if (typeof d !== 'object' || d === null) d = {};
    if (!d.startedAt || (Date.now() - d.startedAt) > 4 * 60 * 60 * 1000) {
      d = { startedAt: Date.now(), calls: {} };
    }
    d.calls[signature] = (d.calls[signature] || 0) + 1;
    // P2-21: atomic write — see _recordRecentEdit above for rationale.
    atomicWriteFileSync(f, JSON.stringify(d));
    return d.calls[signature];
  } catch (e) { return 0; }
}

// Pure, read-only budget evaluation shared by `_getBudgetStatus()` and `statusline.cjs`
// so alert (≥80%), spike (>2x rolling daily avg & >$5), and breach (≥100%) stay in lockstep.
function evaluateBudgetStatus(summary, budgetCfg, now) {
  if (!summary) return null;
  var todayCost = summary.todayCost || (summary.today && summary.today.cost) || 0;
  var monthCost = summary.monthCost || (summary.month && summary.month.cost) || 0;
  var d = now || new Date();
  var daysIntoMonth = d.getUTCDate();
  var dailyAvg = daysIntoMonth >= 1 ? monthCost / daysIntoMonth : 0;

  var dailyLimit = budgetCfg && budgetCfg.dailyLimit;
  var monthlyLimit = budgetCfg && budgetCfg.monthlyLimit;
  var autoTuned = false;
  if (!dailyLimit || !monthlyLimit) {
    if (dailyAvg > 5 && daysIntoMonth >= 7) {
      dailyLimit = Math.max(dailyLimit || 0, Math.ceil(dailyAvg * 1.5));
      monthlyLimit = Math.max(monthlyLimit || 0, Math.ceil(dailyAvg * 1.5 * 30));
      autoTuned = true;
    } else {
      dailyLimit = dailyLimit || 50;
      monthlyLimit = monthlyLimit || 1500;
    }
  }

  var dailyPct = Math.round((todayCost / dailyLimit) * 100);
  var monthlyPct = Math.round((monthCost / monthlyLimit) * 100);
  var spike = dailyAvg > 0 && todayCost > dailyAvg * 2.0 && todayCost > 5;

  return {
    todayCost: todayCost,
    monthCost: monthCost,
    dailyLimit: dailyLimit,
    monthlyLimit: monthlyLimit,
    dailyPct: dailyPct,
    monthlyPct: monthlyPct,
    autoTuned: autoTuned,
    spike: spike,
    alert: dailyPct >= 80 || monthlyPct >= 80 || spike,
    breached: dailyPct >= 100 || monthlyPct >= 100,
    dailyAvg: dailyAvg,
  };
}

function _getBudgetStatus() {
  try {
    var budgetFile = path.join(monomindDir(CWD), 'budget.json');
    var summaryFile = path.join(monomindDir(CWD), 'metrics', 'token-summary.json');
    if (!fs.existsSync(summaryFile)) return null;
    var summary = JSON.parse(fs.readFileSync(summaryFile, 'utf-8'));
    var budgetCfg = null;
    if (fs.existsSync(budgetFile)) {
      try { budgetCfg = JSON.parse(fs.readFileSync(budgetFile, 'utf-8')); } catch (_) {}
    }
    var now = new Date();
    var status = evaluateBudgetStatus(summary, budgetCfg, now);
    if (!status) return null;
    if (status.autoTuned) {
      try {
        // P2-21: atomic write — see _recordRecentEdit above for rationale.
        atomicWriteFileSync(budgetFile, JSON.stringify({
          dailyLimit: status.dailyLimit, monthlyLimit: status.monthlyLimit,
          autoTuned: true, tunedAt: now.toISOString(),
          basis: 'rolling avg $' + status.dailyAvg.toFixed(2) + '/day × 1.5',
          note: 'Edit these values to set a hard ceiling. Delete the file to re-tune.',
        }, null, 2));
      } catch (_) {}
    }
    return status;
  } catch (e) { return null; }
}

function _recordHookLatency(handlerName, durationMs, extraEntries) {
  var f = path.join(monomindDir(CWD), 'metrics', 'hook-latency.json');
  // P2-21: hook-latency.json's per-handler count/total/max are aggregated
  // counters written by every hook invocation — a plain read-modify-write
  // silently drops whichever concurrent process wrote last (lost update),
  // not just torn reads. Wrap the whole cycle in a lock (see
  // utils/fs-helpers.cjs claimLock/withLock, same TOCTOU-safe pattern used
  // for the rebuild/spawn locks) so the read and the write happen as one
  // critical section instead of racing.
  try {
    withLock(f + '.lock', function() {
      var d = {};
      try { d = JSON.parse(fs.readFileSync(f, 'utf-8')); } catch (_) {}
      if (typeof d !== 'object' || d === null) d = {};
      var pairs = [[handlerName, durationMs]];
      if (Array.isArray(extraEntries)) {
        for (var i = 0; i < extraEntries.length; i++) pairs.push(extraEntries[i]);
      }
      for (var p = 0; p < pairs.length; p++) {
        var name = pairs[p][0];
        var ms = pairs[p][1];
        var entry = d[name] || { count: 0, total: 0, max: 0 };
        entry.count++;
        entry.total += ms;
        entry.max = Math.max(entry.max, ms);
        entry.mean = Math.round(entry.total / entry.count);
        d[name] = entry;
      }
      d.lastUpdated = Date.now();
      atomicWriteFileSync(f, JSON.stringify(d));
    }, 5000);
  } catch (e) {}
}

function _recordDecisionMarkers(promptText) {
  if (!promptText || typeof promptText !== 'string') return;
  var markers = /\b(let's go with|we (?:chose|decided|picked|will go with)|decision[:\s]|choosing|going with|prefer to|let's use)\b[^\.\n]{0,200}/gi;
  var matches = promptText.match(markers);
  if (!matches || matches.length === 0) return;
  try {
    var f = path.join(monomindDir(CWD), 'decisions.jsonl');
    var entry = JSON.stringify({ ts: Date.now(), excerpts: matches.slice(0, 3), prompt: promptText.slice(0, 400) });
    // P2-26: decisions.jsonl was a pure appendFileSync with no rotation —
    // unlike intelligence-outcomes.jsonl (capped at 500 lines). Cap it the
    // same way so it can't grow unbounded across a long project history.
    appendJsonlWithRotation(f, entry, 500);
  } catch (e) {}
}

module.exports = {
  _recordRecentEdit,
  _getRecentEdits,
  _recordToolCall,
  _getBudgetStatus,
  evaluateBudgetStatus,
  _recordHookLatency,
  _recordDecisionMarkers,
};
