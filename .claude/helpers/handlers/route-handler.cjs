'use strict';
// Extracted from hook-handler.cjs — receives hCtx from dispatcher.
// Behavioral equivalence verified: 133 routing tests pass post-extraction.
// hCtx (hook context) contains all shared state and utility functions:
//   hCtx.hookInput, hCtx.toolInput, hCtx.toolName, hCtx.prompt, hCtx.args, hCtx.CWD
//   hCtx.session
//   hCtx.isSimpleCommand — function defined in main(), passed via hCtx
//   Utility fns: _recordRecentEdit, _findAffectedTests, _recordHookLatency,
//     _getBudgetStatus, _maybeRebuildMonograph,
//     _buildKnowledgeSearchFn, getMonographSuggestions, getMonographNeighbors,
//     runWithTimeout, safeRequire, scanMicroAgentTriggers, _recordGraphTelemetry,
//     _recordDecisionMarkers, _recordToolCall, _openMonographDb, fs, path

const { monomindDir } = require('../utils/setup-dir.cjs');
const path = require('path');
const fs = require('fs');
const pickCore = require('./pick-core.cjs');
const { loopbackOrigin } = require('../utils/token-files.cjs');
const { dashboardTokens, openDashboard } = require('../utils/dashboard-link.cjs');

// ── Advisory output gate ────────────────────────────────────────────────────
// Set MONOMIND_HOOK_QUIET=1 to silence the per-prompt advisory blocks
// ([AUDIT], [CODEBASE], [MONOGRAPH], [INTELLIGENCE], [COST], etc.). Side-effects
// (file writes, telemetry counters, route mutations) are unchanged — only the
// stdout announcement is gated. Default (unset) keeps today's behavior.
var _HOOK_QUIET = String(process.env.MONOMIND_HOOK_QUIET || '').toLowerCase() === '1';
function advisoryLog() {
  if (_HOOK_QUIET) return;
  console.log.apply(console, arguments);
}

// An advisory that says "nothing to do here" is worth one line per session, not
// one per prompt. The marker is a file under .monomind/notices/ keyed by the
// session id (created exclusively, so the first caller wins). No session id, no
// notice: it could not be deduplicated.
function noticeOncePerSession(CWD, sessionId, key) {
  var sid = pickCore.safeSessionId(sessionId);
  if (!sid) return false;
  try {
    var dir = path.join(monomindDir(CWD), 'notices');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, sid + '.' + key), '', { flag: 'wx' });
    return true;
  } catch (e) { return false; }
}

// ── Loopback guard for the Second Brain POST ────────────────────────────────
// The per-prompt lookup sends the user's prompt to the URL in
// .monomind/control.json. A tampered or committed control.json must not be
// able to point that at another host, so only http(s) to 127.0.0.1,
// localhost or ::1 is accepted.
function isLoopbackUrl(raw) {
  return loopbackOrigin(raw) !== '';
}

// ── Intelligence read-path bridge ───────────────────────────────────────────
// route-handler.cjs runs as a fresh node subprocess per invocation, but a
// single process may call handle() more than once (e.g. tests, or a daemon
// wrapper) — cache the dynamic import of the CLI's compiled intelligence
// bridge (hooks-embedding.js -> suggestAgentsFromIntelligence) so repeat
// calls within the same process don't re-resolve/re-import the module.
// suggestAgentsFromIntelligence() reads the SONA/ReasoningBank embedding
// store populated by recordMemoryDecision() on every post-task — this is
// the module that makes stored embedding patterns affect live routing.
var _intelligenceModPromise = null;
function _loadIntelligenceModule(CWD) {
  if (!_intelligenceModPromise) {
    _intelligenceModPromise = (async function() {
      var candidates = [
        path.resolve(CWD, 'packages', '@monomind', 'cli', 'dist', 'src', 'mcp-tools', 'hooks-embedding.js'),
        path.resolve(CWD, 'packages', '@monomind', 'cli', 'node_modules', '@monomind', 'cli', 'dist', 'src', 'mcp-tools', 'hooks-embedding.js'),
      ];
      for (var i = 0; i < candidates.length; i++) {
        if (fs.existsSync(candidates[i])) {
          try {
            return await import(candidates[i]);
          } catch (e) {
            return null;
          }
        }
      }
      return null;
    })();
  }
  return _intelligenceModPromise;
}

// ── Jev decision-model bridge ───────────────────────────────────────────────
// jev-picker.cjs (a sibling helper) asks the configured decision model to pick
// the agent AND the skill in one request, within MONOMIND_JEV_TIMEOUT_MS.
// Not configured / failed / not confident → null, and keyword routing stands.
var _jevPicker;
function _loadJevPicker() {
  if (_jevPicker === undefined) {
    try {
      _jevPicker = require(path.join(__dirname, '..', 'jev-picker.cjs'));
    } catch (e) {
      _jevPicker = null;
    }
  }
  return _jevPicker;
}

// hook-handler.cjs force-exits every hook at this deadline. A configured Jev
// may hold the route hook for its whole window, so that hook gets the window
// plus 1.5 s to persist its route; without Jev it keeps the 5 s exit.
var HOOK_EXIT_MS = 5000;
function routeDeadlineMs(env) {
  env = env || process.env;
  var jp = _loadJevPicker();
  if (!jp || jp.resolveProviders(env).length === 0) return HOOK_EXIT_MS;
  return Math.max(HOOK_EXIT_MS, jp.resolveHookTimeoutMs(env) + 1500);
}

var JEV_BREAKER_MS = 5 * 60 * 1000;
function _jevBreakerPath(CWD) { return path.join(monomindDir(CWD), 'jev-breaker.json'); }
function _jevBreakerOpen(CWD) {
  try { return JSON.parse(fs.readFileSync(_jevBreakerPath(CWD), 'utf-8')).until > Date.now(); } catch (e) { return false; }
}
function _tripJevBreaker(CWD) {
  try { fs.writeFileSync(_jevBreakerPath(CWD), JSON.stringify({ until: Date.now() + JEV_BREAKER_MS })); } catch (e) { /* best effort */ }
}

async function _pickWithJev(CWD, prompt, agents, includeAgentId, skills) {
  var jp = _loadJevPicker();
  if (!jp || jp.resolveProviders(process.env).length === 0) return null;
  // A dead endpoint must not tax every prompt: after a failed pick, skip Jev for 5 min.
  if (_jevBreakerOpen(CWD)) return null;
  if (agents.length < 2 && skills.length === 0) return null;
  var failures = [];
  var picked = await jp.pick(prompt, { agents: agents, skills: skills }, {
    include: { agents: includeAgentId ? [includeAgentId] : [] },
    timeoutMs: jp.resolveHookTimeoutMs(process.env),
    hook: true,
    onError: function (err) { failures.push(err.provider + ': ' + err.message); },
  });
  if (failures.length) advisoryLog('[JEV] ' + failures.join('; ') + (picked ? '' : ' — using keyword routing'));
  if (!picked) {
    if (failures.length) _tripJevBreaker(CWD);
    return null;
  }
  var skillById = {};
  skills.forEach(function (s) { skillById[s.id] = s; });
  return {
    provider: picked.provider,
    usage: picked.usage,
    agent: jp.acceptAgent(picked.agent),
    // Jev answered the question (at any confidence): no keyword pick replaces it.
    agentResponded: !!picked.agent,
    agentConfidence: picked.agent ? picked.agent.confidence : 0,
    agentRanked: picked.agent ? picked.agent.ranked : [],
    skillResponded: !!picked.skill,
    // Only a confident skill answer (including a confident "none fits") names a skill.
    skillAnswered: !!picked.skill && picked.skill.confidence >= jp.resolveMinConfidence(process.env),
    skills: jp.acceptSkills(picked.skill).map(function (id) { return skillById[id]; }).filter(Boolean),
  };
}

// The prompt's pick, as the legacy result object the enrichment below reads.
// Agents and skills both come from the shared catalogs (registry.json and the
// skill index through jev-picker), the same the CLI pickers rank.
async function _decidePick(CWD, prompt) {
  var jp = _loadJevPicker();
  // The skill index is read below: rebuild it first when a skill/command tree
  // is newer (a stat scan, plus a ~30 ms build only when stale). Fails open:
  // the catalog still drops entries whose file is gone.
  try { pickCore.ensureSkillRegistryFresh(CWD); } catch (e) { /* keep the index as it is */ }
  var agents = jp ? jp.loadAgentCatalog(CWD) : [];
  var skills = jp ? jp.loadSkillCatalog(CWD) : [];
  var skillMatches = pickCore.rankSkills(jp, prompt, skills);
  // Outcome prior (pick-stats.cjs): a bounded re-rank from past adherence and
  // subagent success; the file is small and read once per prompt.
  var stats = null;
  try { stats = require(path.join(__dirname, '..', 'pick-stats.cjs')).load(CWD); } catch (e) { /* no prior */ }
  var keywordCands = pickCore.rankAgents(jp, prompt, agents, stats);
  var jev = await _pickWithJev(CWD, prompt, agents, keywordCands[0] && keywordCands[0].id, skills);
  var pick = pickCore.decide({ agents: agents, keywordCands: keywordCands, skillMatches: skillMatches, jev: jev });
  // Jev's skill answer replaces keyword skill matches, including "none fits"
  // and an answer below its bar (no skills then).
  if (jev && jev.skillResponded) {
    skillMatches = jev.skills.map(function (s, i) {
      return { skill: s.id, invoke: s.invoke, description: s.description || '', score: i === 0 ? 2 : 1, source: 'jev' };
    });
  }
  return {
    pick: pick,
    result: {
      agent: pick.agent ? pick.agent.name : null,
      agentSlug: pick.agent ? pick.agent.id : null,
      confidence: pick.confidence,
      reason: pick.method,
      routingMethod: pick.method,
      skillMatches: skillMatches,
    },
  };
}


// ── Second Brain injection ──────────────────────────────────────────────────
// The one advisory that is an exception to MONOMIND_HOOK_QUIET: the excerpts
// are the content the user asked monomind to put in front of the model, not a
// banner. The excerpt block and the once-per-session setup notice (when
// semantic injection cannot run) print under QUIET (sbLog); the per-prompt
// "no match" and "already shown" advisories stay on advisoryLog.
function sbLog(msg) {
  console.log(msg);
}

// Why the document store answered with keyword matching (#894). Only these
// fixed texts are printed, never a string from the response.
var SB_FALLBACK_REASONS = {
  'no-embedding-model': 'no embedding model, run `monomind download-embeddings`',
  'other-model-vectors':
    'entries were embedded with another model, run `monomind memory backfill`',
  'embedding-failed': 'embedding generation failed',
  'empty-query': 'empty query',
  'no-semantic-matches': 'nothing above the similarity threshold',
};

// The whole wait for the warm server (#416: was 900 ms; a hung one must not
// hold the prompt for long). The server gets less, so it can still answer with
// what it has found when auxiliary searches run long (#899).
var SB_TIMEOUT_MS = 600;
var SB_DEADLINE_MS = 400;
var SB_EXCERPT_CHARS = 160;
// Query coverage a chunk of the keyword fallback must reach to be injected
// (#900), calibrated on the retrieval gate's dev split: just above the best
// coverage of any dev question no chunk answers.
var SB_FALLBACK_FLOOR = 0.7;

async function _injectSecondBrain(hCtx, CWD, hookInput, prompt) {
  // ── Second Brain: per-request knowledge injection ──────────────────
  // When the project has an indexed knowledge base, surface the most
  // relevant excerpts for THIS prompt so Claude has them without having
  // to decide to call knowledge_search. Semantic-first via the dashboard
  // server's warm /api/knowledge/search (it holds the local embedding
  // model hot — a hook subprocess can't afford a 1-3s model load per
  // prompt); tokenized keyword scoring over chunks.jsonl as the fallback
  // when the server is down or still warming.
  try {
    var sbPrompt = String(prompt || '');
    // Skip slash commands and low-content prompts — injection would be
    // noise. A prompt earns injection only when it carries at least two
    // substantive terms ("what is next" / "ok go ahead" / "thanks" carry
    // zero-to-one and must stay quiet; a real question about the project
    // clears this easily).
    var _SB_FILLER = new Set(['what', 'whats', 'is', 'are', 'was', 'were', 'the', 'this', 'that', 'these', 'those',
      'next', 'now', 'then', 'and', 'but', 'for', 'not', 'you', 'your', 'can', 'could', 'should', 'would', 'will',
      'lets', 'let', 'make', 'made', 'making', 'please', 'okay', 'yes', 'yeah', 'sure', 'thanks', 'thank',
      'ahead', 'continue', 'proceed', 'more', 'again', 'how', 'why', 'when', 'where', 'who', 'which',
      'with', 'about', 'from', 'into', 'onto', 'over', 'under', 'all', 'any', 'some', 'one', 'two', 'just',
      'like', 'want', 'need', 'get', 'got', 'here', 'there', 'still', 'also', 'too', 'very', 'really',
      'them', 'they', 'their', 'theirs', 'its', 'our', 'ours', 'him', 'her', 'his', 'hers',
      'order', 'done', 'doing', 'did', 'does', 'goes', 'going', 'went', 'come', 'came', 'good', 'great', 'nice', 'fine']);
    var _sbSubstantive = sbPrompt.toLowerCase().split(/[^a-z0-9]+/).filter(function(t) {
      return t.length >= 3 && !_SB_FILLER.has(t);
    });
    if (_sbSubstantive.length >= 2 && sbPrompt.charAt(0) !== '/') {
      // Gate on ANY knowledge, resolved from the nearest enclosing project.
      //
      // This used to require CWD/.monomind/knowledge/chunks.jsonl, which is
      // written ONLY by the monograph god-node injector — so a user who ran
      // `doc ingest ./docs` and populated the real document store (the
      // corpus the warm endpoint below actually serves) got zero injection
      // unless they also happened to have a monograph DB. doc-metadata.jsonl
      // is the marker for that store; either one means there is knowledge
      // worth searching. The upward walk matches the CLI, which keys the
      // store to the project root, so a session started in a package
      // subdirectory still finds its brain.
      var sbRoot = null;
      var sbProbe = CWD;
      for (var _sbUp = 0; _sbUp < 8; _sbUp++) {
        var _sbK = path.join(monomindDir(sbProbe), 'knowledge');
        if (fs.existsSync(path.join(_sbK, 'chunks.jsonl')) || fs.existsSync(path.join(_sbK, 'doc-metadata.jsonl'))) { sbRoot = sbProbe; break; }
        var _sbParent = path.dirname(sbProbe);
        if (_sbParent === sbProbe) break;
        sbProbe = _sbParent;
      }
      var sbKnowledgeDir = sbRoot && path.join(monomindDir(sbRoot), 'knowledge');
      if (sbRoot) {
        var sbHits = null;
        var sbMethod = 'keyword';
        // Which corpus answered. The two paths are NOT the same corpus and
        // deliberately so:
        //   'second-brain'         — the full ingested document store
        //                            (knowledge:shared in SQLite, superseded
        //                            versions filtered out server-side).
        //   'project-instructions' — the keyword fallback over
        //                            .monomind/knowledge/chunks.jsonl, which
        //                            _autoIndexKnowledge builds from CLAUDE.md,
        //                            CLAUDE.local.md, docs/todo.md and monograph
        //                            god-nodes ONLY. A hook subprocess cannot
        //                            afford the 1-3s embedding-model load the
        //                            real store needs, so when the warm server
        //                            is down this narrower corpus is all that is
        //                            reachable. It is labelled in the banner
        //                            rather than passed off as the Second Brain.
        var sbCorpus = 'project-instructions';
        // True when the warm server answered (even with zero results): the
        // document store was searched, so an empty answer is a real no-match
        // rather than an unreachable store (#722).
        var sbServerAnswered = false;
        // Why nothing from the document store is injected; logged (#899).
        var sbSkip = null;
        // Set when the server searched the document store by keyword only.
        var sbWhy = '';
        // .monomind/second-brain.json: relevanceFloor, injectionLimit, injectCaptures,
        // holdout, holdoutBy, fusedGate.
        var sbConf = {};
        try { sbConf = JSON.parse(fs.readFileSync(path.join(monomindDir(CWD), 'second-brain.json'), 'utf-8')) || {}; } catch (_) {}
        // Captured web pages are injected only when the project asks for them.
        var sbCaptures = sbConf.injectCaptures === true;
        var sbBlock = require('./knowledge-block.cjs');
        var sbGate = require('./knowledge-gate.cjs');
        var sbSession = hookInput.session_id || hookInput.sessionId;
        // A held-out session runs the same search and logs what it would have
        // injected, but injects nothing (#900).
        var sbArm = sbGate.arm(sbConf, sbSession, sbPrompt);
        // Opt-in (off by default): the warm endpoint judges each hit by its fused
        // score against one calibrated floor, in place of the cosine and
        // coverage floors (#900). The keyword fallback has no such score and
        // keeps its own floor.
        var sbFused = sbGate.fusedGate(sbConf);
        // Opt-in (off by default): restore keyword-mode and local-fallback injection.
        var sbAllowKeyword = sbGate.keywordFallback();
        var sbSemanticNotice = null;
        // Set when the server judged each hit against the injection floors.
        var sbJudged = false;
        var sbHasFloor = typeof sbConf.relevanceFloor === 'number';

        // Semantic path: warm control-server endpoint. The prompt goes only to
        // the user's own dashboard holding this project's token, proven before
        // anything is sent (utils/dashboard-link.cjs). A project with no token is
        // unpaired and nothing is contacted; either way only the local
        // project-instructions search runs then.
        try {
          // CWD first, then the resolved project root. CWD-first keeps an
          // existing working pairing byte-identical; the root fallback is
          // what stops a subdirectory session from reading no token at all,
          // silently failing auth and reporting keyword where the warm
          // server would have answered semantic.
          var sbCtrlUrl = 'http://localhost:4242';
          var sbCtrlPid = null;
          var _sbCfgDirs = sbRoot && sbRoot !== CWD ? [CWD, sbRoot] : [CWD];
          for (var _sbCi = 0; _sbCi < _sbCfgDirs.length; _sbCi++) {
            try {
              var sbCtl = JSON.parse(fs.readFileSync(path.join(monomindDir(_sbCfgDirs[_sbCi]), 'control.json'), 'utf-8'));
              if (sbCtl.url) { sbCtrlUrl = sbCtl.url; sbCtrlPid = sbCtl.pid; break; }
            } catch (_) {}
          }
          // #416: a server whose recorded pid is gone cannot answer — skip
          // the POST instead of paying its timeout on every prompt. A
          // missing/0 pid (not yet paired) can't be judged, so it is tried.
          if (Number.isInteger(sbCtrlPid) && sbCtrlPid > 0) {
            try { process.kill(sbCtrlPid, 0); } catch (e) {
              if (!e || e.code !== 'EPERM') { sbSkip = 'dead-pid'; throw new Error('control server pid not alive'); }
            }
          }
          var sbOrigin = loopbackOrigin(sbCtrlUrl);
          if (!sbOrigin) { sbSkip = 'not-loopback'; throw new Error('control.json url is not loopback'); }
          var sbPairing = dashboardTokens(
            _sbCfgDirs.map(function(d) { return monomindDir(d); }), sbOrigin);
          if (!sbPairing.length) { sbSkip = 'unpaired'; throw new Error('no dashboard paired with this project'); }
          // One wait for the check and the search together.
          var sbSignal = AbortSignal.timeout(SB_TIMEOUT_MS);
          var sbServer = await openDashboard(sbOrigin, sbPairing, { signal: sbSignal });
          if (!sbServer) { sbSkip = 'unverified'; throw new Error('dashboard not verified'); }
          // On the connection that was just proven, and on no other.
          var sbResp;
          try {
            sbResp = await sbServer.request({
              method: 'POST',
              path: '/api/knowledge/search',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                query: sbPrompt, namespace: 'knowledge:shared', limit: 3,
                deadlineMs: SB_DEADLINE_MS, excerptChars: SB_EXCERPT_CHARS,
                excludeCaptures: !sbCaptures,
                // Serve only hits that clear the injection floors (#900);
                // undefined leaves the server's floors in place.
                abstain: true,
                relevanceFloor: sbHasFloor ? sbConf.relevanceFloor : undefined,
                fusedFloor: sbFused,
              }),
              signal: sbSignal,
            });
          } finally {
            sbServer.close();
          }
          if (sbResp.status >= 200 && sbResp.status < 300) {
            var sbData = JSON.parse(sbResp.text);
            var sbResults = sbData && Array.isArray(sbData.results) ? sbData.results : [];
            if (!sbResults.length && sbData && Array.isArray(sbData.partial) && sbData.partial.indexOf('documents') !== -1) {
              // The deadline passed before the documents were searched.
              sbSkip = 'timeout';
            } else {
              sbServerAnswered = true;
              sbMethod = sbData && sbData.method === 'semantic' ? 'semantic' : 'keyword';
              sbCorpus = 'second-brain';
              if (sbGate.isKeywordOnlySearch(sbData) && !sbAllowKeyword) {
                // Inject nothing when semantic search could not run unless
                // MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK=1 restores keyword mode.
                sbHits = [];
                sbSemanticNotice = sbGate.semanticUnavailableNotice(sbData);
                sbSkip = (sbSemanticNotice && sbSemanticNotice.skipReason)
                  || (sbData && sbData.fallbackReason)
                  || (sbResults.length ? 'keyword-disabled' : 'empty');
              } else {
                if (sbMethod !== 'semantic'
                    && Object.prototype.hasOwnProperty.call(SB_FALLBACK_REASONS, sbData.fallbackReason)) {
                  sbWhy = SB_FALLBACK_REASONS[sbData.fallbackReason];
                }
                // Filtered here too: a server from an older version ignores the request.
                sbHits = sbResults.filter(function(r) { return sbCaptures || !sbBlock.isCapture(r); }).map(function(r) {
                  var src = (r.tags || []).find(function(t) { return t.indexOf('src:') === 0; });
                  var stale = (r.tags || []).indexOf('stale:unreadable') !== -1;
                  var value = stale ? String(r.content || '').replace(/^\[stale: [^\]\n]*\]\s*/, '') : r.content;
                  return { key: r.key, value: value, stale: stale, score: r.score, relevance: r.relevance, relevanceBy: r.relevanceBy, global: !!r.global, kind: sbBlock.kindOf(r), metadata: src ? { filePath: src.slice(4) } : {} };
                });
                // A server without the fused gate judged them by its other floors.
                if (sbFused !== undefined && sbHits.length) {
                  sbHits = sbHits.filter(function(h) { return h.relevanceBy === 'fused'; });
                  if (!sbHits.length) sbSkip = 'server-without-fused-gate';
                }
                // A server from before #900 serves hits without their evidence.
                sbJudged = sbHits.length > 0 && sbHits.every(function(h) { return typeof h.relevance === 'number'; });
                if (!sbHits.length && !sbSkip) sbSkip = 'empty';
              }
            }
          } else {
            sbSkip = sbResp.status === 401 || sbResp.status === 403 ? 'auth' : 'http-' + sbResp.status;
          }
        } catch (e) { /* server down or warming — fall back below */
          if (!sbSkip) sbSkip = (sbSignal && sbSignal.aborted) || (e && e.name === 'TimeoutError') ? 'timeout' : 'unreachable';
        }

        if (!sbServerAnswered && sbAllowKeyword) {
          // Scored by absolute coverage of the prompt's substantive words, so
          // a few common words cannot lift the best chunk to 1.0 (#900).
          var sbSearch = hCtx._buildKnowledgeSearchFn(sbKnowledgeDir);
          sbHits = await hCtx.runWithTimeout(
            function() {
              return sbSearch(sbPrompt, {
                namespace: 'knowledge:shared', limit: 3, minScore: sbHasFloor ? sbConf.relevanceFloor : SB_FALLBACK_FLOOR,
                terms: _sbSubstantive, skipFiles: sbGate.INSTRUCTION_FILES,
              });
            },
            'second-brain-inject'
          );
          if (Array.isArray(sbHits)) {
            sbHits = sbHits.map(function(h) { return Object.assign({}, h, { relevance: h.score, relevanceBy: 'coverage' }); });
            sbJudged = true;
          }
        } else if (!sbServerAnswered && !sbAllowKeyword && sbGate.hasIngestedDocuments(sbKnowledgeDir)) {
          sbSemanticNotice = sbGate.noDashboardNotice(sbSkip);
        }
        // Relevance floor: injecting weak matches pollutes every prompt's
        // context — configurable via .monomind/second-brain.json, default
        // 0.65 for semantic hits, 0.5 for the noisier keyword fallback.
        // #416: at the old 0.35 floor, 2 of 27 injected excerpts were
        // relevant. Semantic scores are gte-modernbert cosine (+0.05 for
        // project hits, see routes-org-knowledge.mjs), where unrelated
        // prose in the same repo routinely lands at 0.4–0.6.
        // Since #900 the floors are the server's (raw cosine for vector hits,
        // query coverage for keyword-only ones, see INJECTION_FLOORS) and the
        // fallback's (SB_FALLBACK_FLOOR); this one is for a server from before.
        var sbFloor = sbMethod === 'keyword' ? 0.5 : 0.65;
        var sbInjectionLimit = 3;
        if (sbHasFloor) sbFloor = sbConf.relevanceFloor;
        if (typeof sbConf.injectionLimit === 'number' && sbConf.injectionLimit > 0) sbInjectionLimit = sbConf.injectionLimit;
        if (sbHits && !sbJudged) sbHits = sbHits.filter(function(h) { return (h.score || 0) >= sbFloor; });
        if (sbServerAnswered && !sbSkip && !sbHits.length) sbSkip = 'below-floor';
        // The session already holds the instruction files.
        if (sbHits) sbHits = sbHits.filter(function(h) { return !sbGate.fromInstructionFile(h); });
        // One excerpt by default; a runner-up only rides along when it
        // scores within 0.03 of the top hit on the same evidence (a genuine
        // tie, not a tail). The order is the search's own: it fuses keyword and
        // vector rankings, whose scores do not compare (#895).
        if (sbHits && sbHits.length > 1) {
          var sbValue = function(h) { return (sbJudged ? h.relevance : h.score) || 0; };
          var sbTop = sbHits[0];
          sbHits = sbHits.filter(function(h, i) {
            return i === 0 || (h.relevanceBy === sbTop.relevanceBy && Math.abs(sbValue(sbTop) - sbValue(h)) <= 0.03);
          });
        }
        // An excerpt goes in once per session.
        var sbFound = sbHits ? sbHits.length : 0;
        if (sbHits) sbHits = sbGate.unseen(CWD, sbSession, sbHits);
        var sbDeduped = sbFound - (sbHits ? sbHits.length : 0);
        if (sbHits && sbHits.length > sbInjectionLimit) sbHits = sbHits.slice(0, sbInjectionLimit);

        // No dashboard proved itself: the prompt stayed on this machine's disk.
        var sbUnproven = sbSkip === 'unpaired' || sbSkip === 'unverified';
        var sbText = '';
        if (sbHits && sbHits.length > 0) {
          var sbSource = sbCorpus === 'second-brain'
            ? 'the Second Brain document store'
            : 'project instructions only (CLAUDE.md/todo — '
              + (sbUnproven ? 'no verified dashboard, prompt not sent)' : 'Second Brain store unreachable)');
          var sbHow = sbCorpus === 'second-brain' && sbWhy ? sbMethod + ': ' + sbWhy : sbMethod;
          var sbLines = ['[SECOND BRAIN] ' + sbHits.length + ' relevant excerpt(s) (' + sbHow + ') from ' + sbSource + ':'];
          var sbShown = sbHits.map(function(sbH) {
            var sbSrc = (sbH.metadata && sbH.metadata.filePath) ? String(sbH.metadata.filePath).split('/').slice(-2).join('/') : sbH.key;
            // Chunks carry a leading "§ Title · A > B" line: the section path.
            var sbRaw = String(sbH.value || '');
            // Without a line break within 160 characters it is text, not a title.
            var sbSecM = /^\s*§(?=[^\n]{0,160}\n)[^\S\n]*(\S[^\n]*)\n/.exec(sbRaw);
            var sbSection = sbSecM ? sbSecM[1].trim() : '';
            var sbExcerpt = sbSecM ? sbRaw.slice(sbSecM[0].length) : sbRaw;
            return { source: sbSrc, global: sbH.global, stale: sbH.stale, kind: sbH.kind || 'project file', section: sbSection, text: sbExcerpt };
          });
          sbLines = sbLines.concat(sbBlock.format(sbShown, SB_EXCERPT_CHARS));
          sbLines.push('  (deeper lookup: mcp__monomind__knowledge_search or `monomind doc search -q "..."`)');
          sbText = sbLines.join('\n');
        }
        // The holdout arm injects nothing; what it would have injected counts as
        // shown, so its later prompts match those of a session with injection.
        var sbHeld = sbArm === 'off' && !!sbText;
        if (sbText) sbGate.remember(CWD, sbSession, sbHits);

        // Telemetry: append one JSONL line per evaluated prompt so the
        // thresholds above can be tuned from real usage (and misses can
        // seed the golden-set eval). Prompt text is NOT logged.
        try {
          var sbMetricsDir = path.join(monomindDir(CWD), 'metrics');
          fs.mkdirSync(sbMetricsDir, { recursive: true });
          var sbMetricsFile = path.join(sbMetricsDir, 'second-brain.jsonl');
          try {
            if (fs.existsSync(sbMetricsFile) && fs.statSync(sbMetricsFile).size > 512 * 1024) {
              var sbOld = fs.readFileSync(sbMetricsFile, 'utf-8').trim().split('\n');
              fs.writeFileSync(sbMetricsFile, sbOld.slice(-500).join('\n') + '\n', 'utf-8');
            }
          } catch (_) {}
          // Derive store provenance from individual hits: 'project', 'global',
          // or 'mixed' when both brains contributed. Hits carry a boolean
          // `global` flag set by the warm endpoint / fallback path above.
          var _sbStore = 'none';
          if (sbHits && sbHits.length > 0) {
            var _sbHasProject = false, _sbHasGlobal = false;
            for (var _sbSi = 0; _sbSi < sbHits.length; _sbSi++) {
              if (sbHits[_sbSi].global) _sbHasGlobal = true; else _sbHasProject = true;
            }
            _sbStore = _sbHasProject && _sbHasGlobal ? 'mixed' : _sbHasGlobal ? 'global' : 'project';
          }
          fs.appendFileSync(sbMetricsFile, JSON.stringify({
            ts: Date.now(),
            method: sbMethod,
            hits: sbHits ? sbHits.length : 0,
            topScore: sbHits && sbHits[0] ? Number((sbHits[0].score || 0).toFixed(3)) : null,
            promptLen: sbPrompt.length,
            terms: _sbSubstantive.length,
            corpus: sbCorpus,
            injected: !!sbText && !sbHeld,
            ...(sbFused !== undefined ? { gate: 'fused' } : {}),
            store: _sbStore,
            // Token counts only (#900): what reached the prompt, and in the
            // holdout arm what would have.
            arm: sbArm,
            tokens: sbHeld ? 0 : sbGate.tokens(sbText),
            ...(sbHeld ? { heldTokens: sbGate.tokens(sbText) } : {}),
            ...(sbDeduped ? { deduped: sbDeduped } : {}),
            ...(sbSkip ? { skip_reason: sbSkip } : {}),
          }) + '\n', 'utf-8');
        } catch (_) { /* telemetry never blocks */ }

        if (sbHeld) {
          /* held out: nothing is printed, not even a notice */
        } else if (sbText) {
          sbLog(sbText);
        } else if (sbSemanticNotice) {
          if (sbArm !== 'off' && noticeOncePerSession(CWD, sbSession, sbSemanticNotice.key)) {
            sbLog(sbSemanticNotice.message);
          }
        } else {
          // Ran but found nothing: distinguishable from "never looked" — but
          // only when the real document store was searched. A miss over the
          // project-instructions fallback says nothing about the user's
          // documents, so it is reported as skipped (store unreachable).
          if (sbDeduped) {
            advisoryLog('[SECOND BRAIN] the matching excerpt was already shown in this session');
          } else if (sbCorpus === 'second-brain' || sbServerAnswered) {
            advisoryLog('[SECOND BRAIN] no match for this prompt (searched the Second Brain document store'
              + (sbWhy ? '; keyword: ' + sbWhy : '') + ')');
          }
          // Skip notices (unverified dashboard / unreachable store / no store /
          // low-content prompt) are recorded in telemetry JSONL above and never
          // printed to stdout — they carry no actionable signal for the model.
        }
      }
    }
  } catch (e) { /* non-fatal — knowledge injection must never block a prompt */ }
}

module.exports = {
  routeDeadlineMs: routeDeadlineMs,
  isLoopbackUrl: isLoopbackUrl,
  secondBrain: { timeoutMs: SB_TIMEOUT_MS, deadlineMs: SB_DEADLINE_MS, excerptChars: SB_EXCERPT_CHARS },
  handle: async function(hCtx) {
    var hookStart = Date.now();
    var prompt = hCtx.prompt;
    var hookInput = hCtx.hookInput;
    var CWD = hCtx.CWD;

    // For slash commands and single-action invocations: no pick. The command
    // becomes the session's route (agent null, skill = the command) so later
    // spawns are not scored against an earlier prompt's pick.
    if (hCtx.isSimpleCommand(prompt)) {
      try {
        var cmdLabel = (typeof prompt === 'string' && prompt.trim().startsWith('/'))
          ? prompt.trim().split(/\s+/)[0]          // e.g. "/ts"
          : (hookInput.commandName || hookInput.command_name || 'command');
        pickCore.persistCommandRoute(CWD, {
          command: cmdLabel,
          sessionId: hookInput.session_id || hookInput.sessionId,
        });
      } catch (e) { /* non-fatal */ }
      return;
    }

    // Claude Code's own turns (task notifications, reminder-only prompts,
    // slash-command expansions) carry no user intent: no pick, no record.
    if (pickCore.isSystemPrompt(prompt)) return;

    // A trivial reply ("thanks", "ok", "continue") gets nothing: no pick, no
    // record (the session's earlier route still describes the work in
    // progress), and none of the enrichment below — graph, Second Brain,
    // banners — whose cost it can't repay (#415).
    if (pickCore.isTrivialPrompt(prompt)) return;

    {
      // ── The pick, in BOTH modes: Jev over the agent registry, else a strong
      //    keyword match over the same registry (bounded by
      //    MONOMIND_JEV_HOOK_TIMEOUT_MS and the failure breaker). Its one
      //    [PICK] line reaches Claude even under MONOMIND_HOOK_QUIET — it is
      //    the hook's answer, not an advisory banner.
      var decided = await _decidePick(CWD, prompt);
      var result = decided.result;
      var pickLine = pickCore.formatPickLine(decided.pick);
      if (pickLine) console.log(pickLine);
      try {
        pickCore.persistRoute(CWD, {
          pick: decided.pick,
          prompt: prompt,
          sessionId: hookInput.session_id || hookInput.sessionId,
          shown: !!pickLine,
        });
      } catch (e) { /* non-fatal */ }

      // When QUIET: the advisory output is suppressed anyway, so skip the
      // expensive enrichment below (embedding search, monograph DB queries,
      // metrics reads, episodes search). Second Brain injection is the one
      // exception and still runs.
      if (_HOOK_QUIET) { await _injectSecondBrain(hCtx, CWD, hookInput, prompt); return; }

      // ── Intelligence embedding suggestion (SONA/ReasoningBank read path) ──
      // An advisory signal only: its agent labels come from post-task records,
      // not the registry, so it never replaces the pick. Bounded by a 2 s budget
      // that shrinks after a slow Jev attempt so the hook exits in time.
      var intelBudgetMs = Math.min(2000, Math.max(0, routeDeadlineMs(process.env) - 500 - (Date.now() - hookStart)));
      if (intelBudgetMs > 0) try {
        var intelResult = await Promise.race([
          (async function() {
            var mod = await _loadIntelligenceModule(CWD);
            if (!mod || !mod.suggestAgentsFromIntelligence) return null;
            return await mod.suggestAgentsFromIntelligence(prompt);
          })(),
          new Promise(function(resolve) { setTimeout(function() { resolve(null); }, intelBudgetMs); })
        ]);
        if (intelResult && intelResult.agents && intelResult.agents.length > 0) {
          var topIntelAgent = intelResult.agents[0];
          var intelConf = intelResult.confidence != null ? intelResult.confidence : 0;
          result.intelligenceSuggestion = { agents: intelResult.agents, confidence: intelConf };
          if (topIntelAgent !== result.agent) {
            advisoryLog('[INTELLIGENCE] Embedding suggestion: ' + topIntelAgent + ' (confidence ' + intelConf.toFixed(2) + ')');
          }
        }
      } catch (e) { /* non-fatal — intelligence system unavailable or timed out */ }

      // ── Agent success pattern lookup ──────────────────────────
      try {
        var patternDb = hCtx._openMonographDb();
        if (patternDb) {
          var cutoff = Date.now() - 30 * 86400000;
          var patterns = patternDb.prepare(
            'SELECT agent_type, COUNT(*) as total, SUM(CASE WHEN success=1 THEN 1 ELSE 0 END) as wins FROM agent_interactions WHERE timestamp > @cutoff GROUP BY agent_type HAVING total >= 3'
          ).all({ cutoff: cutoff });
          if (patterns.length > 0) {
            var patternMap = {};
            for (var pi = 0; pi < patterns.length; pi++) {
              patternMap[patterns[pi].agent_type] = {
                total: patterns[pi].total,
                successRate: Math.round(patterns[pi].wins / patterns[pi].total * 100)
              };
            }
            var routedAgent = result.agent;
            var routedPattern = patternMap[routedAgent];
            // Find if there's a clearly better agent
            if (routedPattern && routedPattern.successRate < 50) {
              var best = patterns.reduce(function(a, b) { return (b.wins/b.total) > (a.wins/a.total) ? b : a; });
              if (best.wins / best.total > 0.8 && best.agent_type !== routedAgent) {
                advisoryLog('[AGENT_PATTERN] Historical: ' + best.agent_type + ' (' + Math.round(best.wins/best.total*100) + '% success, n=' + best.total + ') outperforms ' + routedAgent + ' (' + routedPattern.successRate + '%)');
              }
            }
            result.historicalPattern = patternMap;
          }
        }
      } catch (e) { /* non-fatal — agent_interactions table may not exist */ }

      // ── Routing feedback accuracy check ──────────────────────
      try {
        var rfPath = path.join(monomindDir(CWD), 'routing-feedback.jsonl');
        var MAX_RF = 256 * 1024;
        if (fs.existsSync(rfPath) && fs.statSync(rfPath).size <= MAX_RF) {
          var rfLines = fs.readFileSync(rfPath, 'utf-8').trim().split('\n').filter(Boolean);
          // Check last 50 entries for this agent's feedback
          var routedAgent = result.agent;
          var recentRf = rfLines.slice(-50);
          var agentFeedback = [];
          for (var ri = 0; ri < recentRf.length; ri++) {
            try {
              var rfEntry = JSON.parse(recentRf[ri]);
              if (rfEntry.suggestedAgent === routedAgent && typeof rfEntry.intelligenceFeedback === 'boolean') {
                agentFeedback.push(rfEntry.intelligenceFeedback);
              }
            } catch (e) {}
          }
          if (agentFeedback.length >= 3) {
            var successes = agentFeedback.filter(function(f) { return f === true; }).length;
            var accuracy = Math.round(successes / agentFeedback.length * 100);
            if (accuracy < 60) {
              advisoryLog('[ROUTING] Warning: ' + routedAgent + ' routing accuracy ' + accuracy + '% over last ' + agentFeedback.length + ' sessions');
            }
            result.routingAccuracy = accuracy;
          }
        }
      } catch (e) { /* non-fatal */ }

      // monolean: graph-fallback override removed — it compensated for bad agent
      // recommendations that are no longer injected into context. The statusline
      // just shows the keyword router's pick; no need for 50 lines of overrides.

      // ── Dispatch dedup: suppress re-recommending the same agent just dispatched ──
      // agent-start-handler writes last-dispatch.json on SubagentStart.
      // If the router picks the same agent within 60s, it's likely the parent re-routing
      // the same prompt — log a note so the LLM can vary its approach.
      try {
        var dispatchPath = path.join(monomindDir(CWD), 'last-dispatch.json');
        var MAX_DISPATCH = 4096;
        if (fs.existsSync(dispatchPath) && fs.statSync(dispatchPath).size <= MAX_DISPATCH) {
          var lastDispatch = JSON.parse(fs.readFileSync(dispatchPath, 'utf-8'));
          var dispatchAge = Date.now() - new Date(lastDispatch.dispatchedAt || 0).getTime();
          var dispatchSid = hookInput.session_id || hookInput.sessionId || null;
          var sameSession = !lastDispatch.sessionId || !dispatchSid || lastDispatch.sessionId === dispatchSid;
          if (dispatchAge < 60000 && sameSession && result.agent && (lastDispatch.agentType === result.agent || lastDispatch.agentType === result.agentSlug)) {
            result.recentlyDispatched = true;
            advisoryLog('[DISPATCH_DEDUP] ' + lastDispatch.agentType + ' was dispatched ' + Math.round(dispatchAge / 1000) + 's ago — consider a different specialist or direct implementation');
          }
        }
      } catch (e) { /* non-fatal */ }

      var output = [];
      var conf = result.confidence != null ? result.confidence : 0;

      // ── Skill auto-activation (the one thing the hook does better than Claude) ──
      var matches = result.skillMatches || [];
      if (matches.length > 0) {
        var topMatch = matches[0];
        // Auto-activate when one skill clearly dominates:
        //   - score >= 2 with at most 2 matches (strong multi-keyword signal), or
        //   - single match with score >= 2 and low agent confidence (skill is better fit)
        var autoInvoke = (topMatch && topMatch.score >= 2 && matches.length <= 2) ||
          (topMatch && topMatch.score >= 2 && matches.length === 1 && conf < 0.7);

        if (autoInvoke) {
          output.push('+======== SKILL AUTO-ACTIVATED ========+');
          output.push('| ' + topMatch.invoke.padEnd(36) + ' |');
          output.push('+======================================+');
        } else {
          output.push('+----------- Matching Skills (invoke via Skill tool) ----------+');
          matches.forEach(function(m, i) {
            output.push('| ' + (i + 1) + '. ' + m.skill.padEnd(28) + (m.description || '').substring(0, 30).padEnd(30) + ' |');
            output.push('|   invoke: ' + m.invoke.substring(0, 51).padEnd(51) + '|');
          });
          output.push('+--------------------------------------------------------------+');
        }
      }

      // Skill suggestions are opt-in (MONOMIND_SKILL_AUTO=1) and still respect QUIET.
      if (output.length > 0 && String(process.env.MONOMIND_SKILL_AUTO || '') === '1' && !_HOOK_QUIET) console.log(output.join('\n'));

      await _injectSecondBrain(hCtx, CWD, hookInput, prompt);

      // Record any decision markers in this prompt (auto-ADR pipeline).
      try { hCtx._recordDecisionMarkers(prompt); } catch (e) {}

      // Cost/budget status is surfaced to the user in statusline.cjs rather than
      // injected into model context on every prompt (still trigger auto-tune if needed).
      try { hCtx._getBudgetStatus(); } catch (e) {}

      // ── Surface daemon metrics warnings (hook latency, token spikes) ──
      try {
        var metricsDir = path.join(monomindDir(CWD), 'metrics');
        // Static metrics banners ([CODEBASE]/[DEEPDIVE]/[ARCHITECTURE]/[MEMORY]/
        // [AUDIT]) carry identical content until the underlying metrics file
        // changes, so re-injecting them on every prompt is pure token waste.
        // Show each at most once per session per file version, keyed on the
        // file's mtime. If the metrics file is rewritten, the banner may fire again.
        var bannerSessId = String((hCtx.hookInput && (hCtx.hookInput.sessionId || hCtx.hookInput.session_id)) || '');
        var bannerShownOnce = function (tag, metricsFilePath) {
          try {
            var mtimeMs = fs.statSync(metricsFilePath).mtimeMs;
            var markerFile = path.join(monomindDir(CWD), 'banner-shown-' + tag + '.json');
            var sessions = Object.create(null);
            if (fs.existsSync(markerFile)) {
              var markerData = JSON.parse(fs.readFileSync(markerFile, 'utf-8'));
              if (markerData && markerData.sessions && typeof markerData.sessions === 'object') {
                var existingKeys = Object.keys(markerData.sessions);
                for (var ek = 0; ek < existingKeys.length; ek++) {
                  var k = existingKeys[ek];
                  if (typeof markerData.sessions[k] === 'number') sessions[k] = markerData.sessions[k];
                }
              } else if (markerData && typeof markerData.sessionId === 'string' && typeof markerData.mtimeMs === 'number') {
                sessions[markerData.sessionId] = markerData.mtimeMs;
              }
            }
            if (sessions[bannerSessId] === mtimeMs) return false;
            delete sessions[bannerSessId];
            sessions[bannerSessId] = mtimeMs;
            var keys = Object.keys(sessions);
            if (keys.length > 50) {
              var trimmed = Object.create(null);
              for (var ki = keys.length - 50; ki < keys.length; ki++) {
                trimmed[keys[ki]] = sessions[keys[ki]];
              }
              sessions = trimmed;
            }
            fs.writeFileSync(markerFile, JSON.stringify({
              sessionId: bannerSessId,
              mtimeMs: mtimeMs,
              sessions: sessions,
              shownAt: new Date().toISOString(),
            }));
            return true;
          } catch (e) { return true; /* unreadable state — show rather than suppress */ }
        };
        // Hook latency warnings
        var latencyFile = path.join(metricsDir, 'hook-latency.json');
        if (fs.existsSync(latencyFile) && fs.statSync(latencyFile).size < 32768) {
          var latencyData = JSON.parse(fs.readFileSync(latencyFile, 'utf-8'));
          if (latencyData && latencyData.avgMs > 500) {
            advisoryLog('[PERF] Hook latency avg ' + Math.round(latencyData.avgMs) + 'ms (target <500ms). Slowest: ' + (latencyData.slowest || 'unknown'));
          }
        }
        // Token spend is shown in statusline.cjs, not injected into model context.
        // Security audit findings
        var secAuditFile = path.join(metricsDir, 'security-audit.json');
        if (fs.existsSync(secAuditFile) && fs.statSync(secAuditFile).size < 32768) {
          var secData = JSON.parse(fs.readFileSync(secAuditFile, 'utf-8'));
          if (secData && secData.findings && secData.findings.length > 0) {
            var serious = secData.findings.filter(function (f) { return f && (f.severity === 'high' || f.severity === 'medium'); });
            if (serious.length > 0) {
              if (bannerShownOnce('security', secAuditFile)) {
                advisoryLog('[SECURITY] ' + serious.length + ' finding(s) from background scan. Review .monomind/metrics/security-audit.json');
              }
            } else if (bannerShownOnce('audit', secAuditFile)) {
              advisoryLog('[AUDIT] ' + secData.findings.length + ' low-severity note(s) (architecture heuristics, not vulnerabilities) — .monomind/metrics/security-audit.json');
            }
          }
        }
        // Codebase map top files (high-centrality god nodes from monograph)
        var mapFile = path.join(metricsDir, 'codebase-map.json');
        if (fs.existsSync(mapFile) && fs.statSync(mapFile).size < 32768) {
          var mapData = JSON.parse(fs.readFileSync(mapFile, 'utf-8'));
          if (mapData && mapData.topFiles && mapData.topFiles.length > 0 && bannerShownOnce('codebase', mapFile)) {
            advisoryLog('[CODEBASE] ' + mapData.topFiles.length + ' high-centrality files. Top: ' + (mapData.topFiles[0].ref || 'unknown') + ' (degree ' + (mapData.topFiles[0].degree || '?') + ')');
          }
          if (mapData && mapData.graphStaleness && mapData.graphStaleness.commitsBehind > 10 && bannerShownOnce('codebase-staleness', mapFile)) {
            advisoryLog('[CODEBASE] Graph index ' + mapData.graphStaleness.commitsBehind + ' commits behind HEAD — run monograph build');
          }
        }
        // Deep dive findings (god nodes, high-degree files from background analysis)
        var deepdiveFile = path.join(metricsDir, 'deepdive.json');
        if (fs.existsSync(deepdiveFile) && fs.statSync(deepdiveFile).size < 32768) {
          var ddData = JSON.parse(fs.readFileSync(deepdiveFile, 'utf-8'));
          if (ddData && ddData.findings && ddData.findings.length > 0) {
            for (var di = 0; di < ddData.findings.length; di++) {
              var finding = ddData.findings[di];
              if (finding.category === 'god_nodes' && finding.items && finding.items.length > 0 && bannerShownOnce('deepdive', deepdiveFile)) {
                var topGod = finding.items[0];
                advisoryLog('[DEEPDIVE] ' + finding.items.length + ' god nodes. Top: ' + (topGod.name || 'unknown') + ' (degree ' + (topGod.degree || '?') + ') in ' + (topGod.file || 'unknown'));
              }
            }
          }
        }
        // Ultralearn insights (bridge nodes crossing community boundaries)
        var ultralearnFile = path.join(metricsDir, 'ultralearn.json');
        if (fs.existsSync(ultralearnFile) && fs.statSync(ultralearnFile).size < 32768) {
          var ulData = JSON.parse(fs.readFileSync(ultralearnFile, 'utf-8'));
          if (ulData && ulData.insightsGained && ulData.insightsGained.length > 0) {
            for (var ui = 0; ui < ulData.insightsGained.length; ui++) {
              var insight = ulData.insightsGained[ui];
              if (insight.category === 'bridge_nodes' && insight.items && insight.items.length > 0 && bannerShownOnce('architecture', ultralearnFile)) {
                var topBridge = insight.items[0];
                advisoryLog('[ARCHITECTURE] ' + insight.items.length + ' bridge nodes crossing community boundaries. Top: ' + (topBridge.name || 'unknown') + ' (' + (topBridge.crossCommunityEdges || '?') + ' cross-edges) in ' + (topBridge.location || 'unknown'));
              }
            }
          }
        }
        // Performance metrics (optimize worker — a one-shot process, not a daemon)
        var perfFile = path.join(metricsDir, 'performance.json');
        if (fs.existsSync(perfFile) && fs.statSync(perfFile).size < 32768) {
          var perfData = JSON.parse(fs.readFileSync(perfFile, 'utf-8'));
          if (perfData && perfData.workerProcessMemoryUsage) {
            var rssBytes = perfData.workerProcessMemoryUsage.rss || 0;
            var rssMB = Math.round(rssBytes / (1024 * 1024));
            if (rssMB > 512) {
              advisoryLog('[PERF] optimize worker RSS ' + rssMB + 'MB (>512MB threshold) at last run — reflects that one-shot process, not a persistent daemon');
            }
          }
        }
        // Memory consolidation health
        var consolFile = path.join(metricsDir, 'consolidation.json');
        if (fs.existsSync(consolFile) && fs.statSync(consolFile).size < 32768) {
          var consolData = JSON.parse(fs.readFileSync(consolFile, 'utf-8'));
          if (consolData && consolData.patternsConsolidated > 0 && bannerShownOnce('memory', consolFile)) {
            advisoryLog('[MEMORY] ' + consolData.patternsConsolidated + ' patterns consolidated into ' + consolData.clustersCreated + ' RAPTOR clusters');
          }
        }
        // Benchmark worker RSS (manual-trigger `daemon trigger -w benchmark`)
        var benchFile = path.join(metricsDir, 'benchmark.json');
        if (fs.existsSync(benchFile) && fs.statSync(benchFile).size < 32768) {
          var benchData = JSON.parse(fs.readFileSync(benchFile, 'utf-8'));
          if (benchData && benchData.benchmarks && benchData.benchmarks.memoryUsage) {
            var benchRssMB = Math.round((benchData.benchmarks.memoryUsage.rss || 0) / (1024 * 1024));
            if (benchRssMB > 512) {
              advisoryLog('[PERF] Benchmark snapshot RSS ' + benchRssMB + 'MB (>512MB threshold) at last `daemon trigger -w benchmark` run');
            }
          }
        }
      } catch (e) { /* non-fatal */ }

      // ── Memory: surface relevant past session context ──────────
      try {
        var epFile = path.join(monomindDir(CWD), 'episodic', 'episodes.jsonl');
        var MAX_EP = 256 * 1024;
        if (fs.existsSync(epFile) && fs.statSync(epFile).size <= MAX_EP) {
          var epRaw = fs.readFileSync(epFile, 'utf-8').trim().split('\n').filter(Boolean);
          if (epRaw.length > 0) {
            // Simple keyword matching against episode summaries
            var promptLower = (prompt || '').toLowerCase();
            var promptTokens = promptLower.match(/[a-z][a-z0-9_-]{2,}/g) || [];
            if (promptTokens.length > 0) {
              var matches = [];
              // Truncate at the last space before maxLen so fragments never
              // end mid-word (falls back to a hard cut for space-less text).
              var truncAtWord = function(s, maxLen) {
                s = String(s || '');
                if (s.length <= maxLen) return s;
                var cut = s.slice(0, maxLen);
                var sp = cut.lastIndexOf(' ');
                return sp > 40 ? cut.slice(0, sp) : cut;
              };
              // Only search last 200 episodes
              var searchEps = epRaw.slice(-200);
              for (var ei = 0; ei < searchEps.length; ei++) {
                try {
                  var ep = JSON.parse(searchEps[ei]);
                  var sumLower = (ep.summary || '').toLowerCase();
                  // Skip if from current session
                  var currentSessId = process.env.CLAUDE_SESSION_ID || '';
                  if (ep.sessionId === currentSessId) continue;
                  // Count keyword overlap
                  var hits = 0;
                  for (var ti = 0; ti < promptTokens.length; ti++) {
                    if (sumLower.includes(promptTokens[ti])) hits++;
                  }
                  var relevance = promptTokens.length > 0 ? hits / promptTokens.length : 0;
                  if (relevance >= 0.3 && hits >= 2) {
                    matches.push({ summary: truncAtWord(ep.summary || '', 120), relevance: relevance, ts: ep.endedAt || 0 });
                  }
                } catch (e) {}
              }
              // Show top 2 most relevant matches — dedupe by fragment text so
              // two episodes from the same conversation don't inject the same
              // truncated snippet twice.
              if (matches.length > 0) {
                matches.sort(function(a, b) { return b.relevance - a.relevance; });
                var topMatches = [];
                var seenFrags = {};
                for (var tmi = 0; tmi < matches.length && topMatches.length < 2; tmi++) {
                  var frag = matches[tmi].summary.replace(/\n/g, ' ').trim();
                  if (seenFrags[frag]) continue;
                  seenFrags[frag] = true;
                  topMatches.push(matches[tmi]);
                }
                var memLines = ['[MEMORY] Relevant past sessions:'];
                for (var mi = 0; mi < topMatches.length; mi++) {
                  var ago = topMatches[mi].ts ? Math.round((Date.now() - topMatches[mi].ts) / 3600000) + 'h ago' : '';
                  memLines.push('  ' + topMatches[mi].summary.replace(/\n/g, ' ').trim() + (ago ? ' (' + ago + ')' : ''));
                }
                advisoryLog(memLines.join('\n'));
              }
            }
          }
        }
      } catch (e) { /* non-fatal */ }

      // Inject monograph top-files hint only when opted in (MONOMIND_ROUTE_GRAPH=1).
      // Off by default: avoids per-prompt token cost and DB work when unused.
      if (String(process.env.MONOMIND_ROUTE_GRAPH || '') === '1') try {
        var legacyStats = path.join(monomindDir(CWD), 'graph', 'stats.json');
        var nodeCount = 0;
        try {
          var hintDb = hCtx._openMonographDb();
          if (hintDb) {
            nodeCount = hintDb.prepare('SELECT COUNT(*) AS c FROM nodes').get().c;
          }
        } catch (e) { /* ignore — fall back to legacy */ }
        if (nodeCount === 0 && fs.existsSync(legacyStats)) {
          try {
            var legacyStatsSt = fs.statSync(legacyStats);
            if (legacyStatsSt.size <= 1024 * 1024) {
              var gStats = JSON.parse(fs.readFileSync(legacyStats, 'utf-8'));
              nodeCount = gStats.nodes || 0;
            }
          } catch (e) { /* ignore */ }
        }
        if (nodeCount > 100 && hCtx._isGraphFresh()) {
          // Pre-resolve top-3 relevant files for the user's prompt — the LLM
          // sees the answer inline instead of being told to call a tool.
          // 3 is enough signal; more files inflate token cost on every prompt.
          var suggestions = hCtx.getMonographSuggestions(prompt, 3);

          // Boost recently-edited files to the top of pre-resolve suggestions.
          // Even when the FTS index hasn't caught up to the latest edits, the
          // LLM should see the files it just modified as the primary context.
          try {
            var recentEditsForRoute = hCtx._getRecentEdits();
            if (recentEditsForRoute.length > 0) {
              // Extract prompt keywords for relevance gating
              var promptWords = (prompt || '').toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) || [];
              var promptWordSet = {};
              for (var pw = 0; pw < promptWords.length; pw++) promptWordSet[promptWords[pw]] = 1;

              var existingFiles = {};
              for (var se = 0; se < suggestions.length; se++) existingFiles[suggestions[se].file || ''] = 1;

              var editBoosts = [];
              for (var re = 0; re < recentEditsForRoute.length && editBoosts.length < 2; re++) {
                var reFile = recentEditsForRoute[re].file;
                // Skip if already in suggestions
                if (existingFiles[reFile]) continue;
                var reName = path.basename(reFile, path.extname(reFile)).toLowerCase();
                // Only boost if filename shares a keyword with the prompt OR the edit is very recent (<3 min)
                var veryRecent = (Date.now() - recentEditsForRoute[re].editedAt) < 3 * 60 * 1000;
                var editMatches = promptWordSet[reName] || veryRecent;
                if (editMatches) {
                  editBoosts.push({ name: path.basename(reFile), label: 'File', file: reFile, deg: 0, _editBoost: true });
                }
              }
              if (editBoosts.length > 0) {
                suggestions = editBoosts.concat(suggestions).slice(0, 3);
              }
            }
          } catch (e) { /* non-fatal */ }

          if (suggestions.length > 0) {
            // Compact single-line format: "[MONOGRAPH] N nodes. Top files: name [Label] — path:line, ..."
            // Matches the agent-start-handler pattern — keeps per-prompt token cost minimal.
            var hintParts = suggestions.map(function(s) {
              var editTag = s._editBoost ? ' ✎' : '';
              var fileLoc = (s.file || '');
              if (fileLoc && s.startLine != null) fileLoc = fileLoc + ':' + s.startLine;
              return s.name + ' [' + s.label + '] — ' + fileLoc + editTag;
            });
            advisoryLog('[MONOGRAPH] ' + nodeCount + ' nodes. Top files: ' + hintParts.join(' · '));
            hCtx._recordGraphTelemetry('preresolve_hit');
          } else {
            // Nothing relevant: say nothing (a generic "call monograph_suggest"
            // line on every prompt carries no information).
            hCtx._recordGraphTelemetry('preresolve_miss');
          }
        } else if (!hintDb || nodeCount > 100) {
          // #328: the gate and these hints switch off when the hooks can't
          // open the graph or it is past the 50-commit limit. Say so once per
          // cause (not per prompt), even under MONOMIND_HOOK_QUIET.
          var offNotice = require('../utils/monograph-resolve.cjs').graphOffNoticeOnce(CWD, hintDb || null);
          if (offNotice) console.log(offNotice);
        }
      } catch(e) {}

      // Swarm mode selection is available on-demand via /mastermind slash command.
    }

    // Task 22: TeamRoutingModes — only log when an explicit swarm config is present
    try {
      var swarmCfgPath = path.join(monomindDir(CWD), 'swarm-config.json');
      if (fs.existsSync(swarmCfgPath)) {
        var swarmCfgSt = fs.statSync(swarmCfgPath);
        var topology22 = swarmCfgSt.size <= 1024 * 1024 ? (JSON.parse(fs.readFileSync(swarmCfgPath, 'utf-8')).topology || 'mesh') : 'mesh';
        var mode22 = topology22 === 'hierarchical' ? 'route' : 'coordinate';
        advisoryLog('[ROUTING_MODE] topology=' + topology22 + ' → mode=' + mode22);
      }
    } catch (e) { /* non-fatal */ }
  }
};
