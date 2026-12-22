'use strict';
// Extracted from hook-handler.cjs — micro-agent trigger scanner and knowledge base helpers.

const { claudeDir, monomindDir } = require('./setup-dir.cjs');
const path = require('path');
const fs = require('fs');

const { _openMonographDb } = require('./monograph.cjs');
const { cleanEntries, atomicWriteFileSync } = require('./fs-helpers.cjs');

const CWD = process.env.CLAUDE_PROJECT_DIR || process.cwd();

function safeRequire(modulePath) {
  try {
    if (fs.existsSync(modulePath)) {
      const origLog = console.log;
      const origError = console.error;
      console.log = () => {};
      console.error = () => {};
      try {
        const mod = require(modulePath);
        return mod;
      } finally {
        console.log = origLog;
        console.error = origError;
      }
    }
  } catch (e) { /* silently fail */ }
  return null;
}

// ── MicroAgent Trigger Scanner ────────────────────────────────────────────────

function _triggerExtractYamlValue(raw) {
  var v = raw.trim();
  if (v.startsWith('"') && v.endsWith('"')) {
    v = v.slice(1, -1).replace(/\\\\/g, '\\');
  } else if (v.startsWith("'") && v.endsWith("'")) {
    v = v.slice(1, -1);
  }
  return v;
}

function _triggerFinalize(partial, agentSlug) {
  return { pattern: partial.pattern, mode: partial.mode || 'inject', priority: partial.priority || 0, agentSlug: agentSlug };
}

function _triggerExtractFromFrontmatter(content, agentSlug) {
  var fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return [];
  var block = fmMatch[1];
  var triggers = [];
  var lines = block.split('\n');
  var inTriggers = false;
  var cur = null;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var trimmed = line.trim();
    var indent = line.length - line.trimStart().length;
    if (trimmed === 'triggers:' || trimmed.startsWith('triggers:')) { inTriggers = true; continue; }
    if (inTriggers && indent === 0 && /^[a-zA-Z]/.test(trimmed)) {
      inTriggers = false;
      if (cur && cur.pattern) triggers.push(_triggerFinalize(cur, agentSlug));
      cur = null; continue;
    }
    if (!inTriggers) continue;
    if (trimmed.startsWith('- pattern:')) {
      if (cur && cur.pattern) triggers.push(_triggerFinalize(cur, agentSlug));
      cur = { pattern: _triggerExtractYamlValue(trimmed.replace(/^- pattern:\s*/, '')), agentSlug: agentSlug };
    } else if (cur && trimmed.startsWith('mode:')) {
      var mv = _triggerExtractYamlValue(trimmed.replace(/^mode:\s*/, ''));
      if (mv === 'inject' || mv === 'takeover') cur.mode = mv;
    } else if (cur && trimmed.startsWith('priority:')) {
      var pv = parseInt(trimmed.replace(/^priority:\s*/, ''), 10);
      if (!isNaN(pv)) cur.priority = pv;
    }
  }
  if (cur && cur.pattern) triggers.push(_triggerFinalize(cur, agentSlug));
  return triggers;
}

function _triggerCollectMdFiles(dir, _depth) {
  var depth = (_depth === undefined) ? 0 : _depth;
  if (depth > 5) return []; // cap recursion depth to prevent stack overflow DoS
  var results = [];
  try {
    var entries = cleanEntries(dir);
    for (var i = 0; i < entries.length; i++) {
      if (results.length >= 200) break; // cap total file count to prevent DoS
      var full = path.join(dir, entries[i]);
      try {
        var st = fs.lstatSync(full);
        if (st.isDirectory()) results = results.concat(_triggerCollectMdFiles(full, depth + 1));
        else if (entries[i].endsWith('.md')) results.push(full);
      } catch (e) {}
    }
  } catch (e) {}
  return results;
}

function _triggerBuildIndex(agentDir) {
  var patterns = [];
  var files = _triggerCollectMdFiles(agentDir);
  for (var i = 0; i < files.length; i++) {
    var content;
    try {
      var _fst = fs.statSync(files[i]);
      if (_fst.size > 256 * 1024) continue; // skip files > 256 KiB to prevent OOM
      content = fs.readFileSync(files[i], 'utf-8');
    } catch (e) { continue; }
    var slug = files[i].split('/').pop().replace(/\.md$/i, '').toLowerCase().replace(/[^a-z0-9-]/g, '-');
    patterns = patterns.concat(_triggerExtractFromFrontmatter(content, slug));
  }
  return patterns;
}

function scanMicroAgentTriggers(prompt) {
  if (!prompt || typeof prompt !== 'string') return { matches: [], injectAgents: [] };
  var indexPath = path.join(monomindDir(CWD), 'trigger-index.json');
  var agentDir = path.join(claudeDir(CWD), 'agents');
  var patterns = [];
  var cacheLoaded = false;

  try {
    if (fs.existsSync(indexPath)) {
      var _idxSt = fs.statSync(indexPath);
      if (_idxSt.size > 512 * 1024) { throw new Error('trigger-index.json exceeds 512 KiB'); }
      var idx = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
      var age = Date.now() - new Date(idx.builtAt || 0).getTime();
      if (age < 3600000 && Array.isArray(idx.patterns)) {
        patterns = idx.patterns;
        cacheLoaded = true;
      }
    }
  } catch (e) {}

  if (!cacheLoaded) {
    patterns = _triggerBuildIndex(agentDir);
    try {
      // P2-21: tmp+rename — multiple concurrent hook processes (route-handler
      // invocations fire per prompt/subagent) can all miss the cache at once
      // and rebuild+write trigger-index.json simultaneously; atomic write
      // prevents a concurrent reader from parsing a half-written file.
      atomicWriteFileSync(indexPath, JSON.stringify({ patterns: patterns, builtAt: new Date().toISOString(), totalAgentsScanned: patterns.length }));
    } catch (e) {}
  }

  patterns.sort(function(a, b) { return (b.priority || 0) - (a.priority || 0); });

  var matches = [];
  var seen = {};
  for (var i = 0; i < patterns.length; i++) {
    var p = patterns[i];
    if (p.mode !== 'inject' && p.mode !== 'takeover') continue;
    if (seen[p.agentSlug]) continue;
    try {
      if (typeof p.pattern !== 'string' || p.pattern.length > 500) continue; // cap pattern length to prevent ReDoS
      var re = new RegExp(p.pattern, 'i');
      var m = re.exec(prompt);
      if (m) {
        seen[p.agentSlug] = true;
        matches.push({ agentSlug: p.agentSlug, mode: p.mode, matchedText: m[0] });
        if (p.mode === 'takeover') {
          return { matches: matches, takeoverAgent: p.agentSlug, injectAgents: [] };
        }
      }
    } catch (e) {}
  }
  return { matches: matches, injectAgents: matches.map(function(m) { return m.agentSlug; }) };
}

// ── Knowledge Base ────────────────────────────────────────────────────────────

var _KNOWLEDGE_STOPWORDS = new Set(['the','and','or','but','if','in','on','to','is','it','be','do','of','for','not','at','by','as','we','us','an','a','i']);

/** The user's instructions to the agent. They are usually kept out of git on
 *  purpose, so only .monomindignore removes them from the keyword fallback. */
var _INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md'];

/**
 * The sources the ignore rules allow: .monomindignore applies to all of them;
 * git's rules to all but the instruction files, unless a user named the file or
 * its directory in `doc ingest` (utils/doc-ignore.cjs).
 */
function _allowedKnowledgeSources(sources) {
  // A source other than the instruction files is read only when its real path
  // is inside the project: a link there can name any file on the machine. The
  // instruction files are the agent's own and are read wherever they lead.
  var realCwd;
  try { realCwd = fs.realpathSync(CWD); } catch (_) { realCwd = CWD; }
  var inside = function(s) {
    if (_INSTRUCTION_FILES.indexOf(path.relative(CWD, s.filePath)) !== -1) return true;
    try {
      var r = path.relative(realCwd, fs.realpathSync(s.filePath));
      return r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r);
    } catch (_) { return false; }
  };
  var existing = sources.filter(function(s) { return fs.existsSync(s.filePath) && inside(s); });
  var relative = existing.map(function(s) {
    return path.relative(CWD, s.filePath).split(path.sep).join('/');
  });
  var excluded = require('./doc-ignore.cjs').leftOut(CWD, relative);
  return existing.filter(function(s, i) {
    var by = excluded.get(relative[i]);
    if (!by) return true;
    if (_INSTRUCTION_FILES.indexOf(relative[i]) === -1) return false;
    if (by === '.gitignore') return true;
    if (String(process.env.MONOMIND_HOOK_QUIET || '') !== '1') {
      console.log('[KNOWLEDGE_EXCLUDED] ' + relative[i] + ' is named by .monomindignore: left out of the keyword fallback');
    }
    return false;
  });
}

/** Enough stemming to match "tests" with "test" and "runs" with "running". */
function _stemWord(word) {
  var s = word;
  if (s.length > 4 && s.endsWith('ies')) s = s.slice(0, -3) + 'y';
  else if (s.length > 5 && s.endsWith('ing')) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith('ed')) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  return s.length > 3 && s.endsWith('e') ? s.slice(0, -1) : s;
}

/**
 * Keyword search scored by absolute query coverage (#900): the IDF-weighted
 * share of `terms` a chunk contains, matched as whole (stemmed) words. The best
 * chunk of a weak match scores low, unlike the share of terms found anywhere in
 * the text, which a few common words lift to 1.0. Chunks from `skipFiles`
 * (base names) are left out.
 */
function _coverageSearch(lines, terms, ns, limit, minScore, skipFiles) {
  var wanted = [];
  terms.forEach(function(t) {
    var s = _stemWord(String(t).toLowerCase());
    if (s && wanted.indexOf(s) === -1) wanted.push(s);
  });
  if (!wanted.length) return [];
  var verdict = require('./doc-ignore.cjs').monomindMatcher();
  var chunks = [];
  var df = wanted.map(function() { return 0; });
  for (var i = 0; i < lines.length; i++) {
    try {
      var chunk = JSON.parse(lines[i]);
      if (ns && chunk.namespace !== ns) continue;
      var source = chunk.metadata && chunk.metadata.filePath;
      if (source && verdict(source) === 'excluded') continue;
      if (source && skipFiles.indexOf(path.basename(source)) !== -1) continue;
      var words = new Set(String(chunk.text || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).map(_stemWord));
      var found = wanted.map(function(w) { return words.has(w); });
      found.forEach(function(f, j) { if (f) df[j]++; });
      chunks.push({ chunk: chunk, found: found });
    } catch (e) {}
  }
  var weights = df.map(function(n) { return Math.log(1 + chunks.length / (1 + n)); });
  var all = weights.reduce(function(a, b) { return a + b; }, 0);
  var results = [];
  chunks.forEach(function(c) {
    var score = 0;
    c.found.forEach(function(f, j) { if (f) score += weights[j]; });
    score = all > 0 ? score / all : 0;
    if (score > 0 && score >= minScore) {
      results.push({ key: c.chunk.chunkId, value: c.chunk.text, score: score, metadata: c.chunk.metadata || {} });
    }
  });
  results.sort(function(a, b) { return b.score - a.score; });
  return results.slice(0, limit);
}

function _buildKnowledgeSearchFn(knowledgeDir) {
  return async function(query, opts) {
    var chunksFile = path.join(knowledgeDir, 'chunks.jsonl');
    if (!fs.existsSync(chunksFile)) return [];
    var lines;
    try {
      var _cSt = fs.statSync(chunksFile);
      if (_cSt.size > 4 * 1024 * 1024) return []; // skip > 4 MiB to prevent OOM
      lines = fs.readFileSync(chunksFile, 'utf-8').trim().split('\n').filter(Boolean);
    } catch (e) { return []; }

    var ns = (opts && opts.namespace) || null;
    var limit = (opts && opts.limit) || 10;
    var minScore = (opts && opts.minScore != null) ? opts.minScore : 0.3;
    if (opts && Array.isArray(opts.terms)) return _coverageSearch(lines, opts.terms, ns, limit, minScore, opts.skipFiles || []);
    var queryTerms = query.toLowerCase().split(/\s+/).filter(function(t) { return t.length >= 2 && !_KNOWLEDGE_STOPWORDS.has(t); });
    if (queryTerms.length === 0) return [];

    // A .monomindignore rule added since the index was built applies at once.
    var verdict = require('./doc-ignore.cjs').monomindMatcher();
    var results = [];
    for (var i = 0; i < lines.length; i++) {
      try {
        var chunk = JSON.parse(lines[i]);
        if (ns && chunk.namespace !== ns) continue;
        var source = chunk.metadata && chunk.metadata.filePath;
        if (source && verdict(source) === 'excluded') continue;
        var textLower = (chunk.text || '').toLowerCase();
        var matchCount = queryTerms.filter(function(t) { return textLower.includes(t); }).length;
        var score = matchCount / queryTerms.length;
        if (score >= minScore) {
          results.push({ key: chunk.chunkId, value: chunk.text, score: score, metadata: chunk.metadata || {} });
        }
      } catch (e) {}
    }
    results.sort(function(a, b) { return b.score - a.score; });
    return results.slice(0, limit);
  };
}

function _autoIndexKnowledge(knowledgeDir) {
  var crypto = require('crypto');
  var sources = [
    { filePath: path.join(CWD, 'CLAUDE.md'), label: 'project-instructions' },
    { filePath: path.join(CWD, 'docs/todo.md'), label: 'project-todo' },
    { filePath: path.join(CWD, 'CLAUDE.local.md'), label: 'local-instructions' },
    { filePath: path.join(CWD, 'README.md'), label: 'project-readme' },
    { filePath: path.join(CWD, 'CONTRIBUTING.md'), label: 'project-contributing' },
    { filePath: path.join(CWD, 'CHANGELOG.md'), label: 'project-changelog' },
  ];

  // Scan doc/ and docs/ directories for markdown files (depth 1 only to keep
  // the keyword index bounded — the full Second Brain ingestion handles deeper
  // trees via the embedding pipeline on init and session-start re-index).
  var _docDirs = ['doc', 'docs'];
  for (var _ddi = 0; _ddi < _docDirs.length; _ddi++) {
    var _ddPath = path.join(CWD, _docDirs[_ddi]);
    try {
      if (fs.existsSync(_ddPath) && fs.statSync(_ddPath).isDirectory()) {
        var _ddFiles = fs.readdirSync(_ddPath);
        for (var _dfi = 0; _dfi < _ddFiles.length; _dfi++) {
          var _dfName = _ddFiles[_dfi];
          if (_dfName.charAt(0) === '.' || _dfName.charAt(0) === '_') continue;
          if (!_dfName.endsWith('.md') && !_dfName.endsWith('.txt')) continue;
          sources.push({ filePath: path.join(_ddPath, _dfName), label: _docDirs[_ddi] + '/' + _dfName });
        }
      }
    } catch (e) {}
  }

  // Before hashing, so a changed ignore rule rebuilds the index.
  sources = _allowedKnowledgeSources(sources);

  var hashInput = '';
  for (var i = 0; i < sources.length; i++) {
    try {
      if (fs.existsSync(sources[i].filePath)) {
        var st = fs.statSync(sources[i].filePath);
        hashInput += sources[i].filePath + ':' + st.size + ':' + st.mtimeMs + ';';
      }
    } catch (e) {}
  }
  try {
    var _sSt = fs.statSync(path.join(monomindDir(CWD), 'graph', 'stats.json'));
    if (_sSt.size > 256 * 1024) { throw new Error('stats.json exceeds 256 KiB'); }
    var statsForHash = JSON.parse(fs.readFileSync(path.join(monomindDir(CWD), 'graph', 'stats.json'), 'utf-8'));
    hashInput += 'monograph:' + (statsForHash.builtAt || 0) + ';';
  } catch(e) {}

  var contentHash = crypto.createHash('md5').update(hashInput).digest('hex');
  var chunksFile = path.join(knowledgeDir, 'chunks.jsonl');
  var hashFile = path.join(knowledgeDir, '.index-hash');
  var existingHash = '';
  try { existingHash = fs.readFileSync(hashFile, 'utf-8').trim(); } catch (e) {}

  var existingChunkCount = 0;
  try { if (fs.existsSync(chunksFile)) { var _ecSt = fs.statSync(chunksFile); if (_ecSt.size <= 4 * 1024 * 1024) { existingChunkCount = fs.readFileSync(chunksFile, 'utf-8').trim().split('\n').filter(Boolean).length; } } } catch (e) {}
  if (existingHash === contentHash && existingChunkCount > 0) return 0;

  var newLines = [];
  for (var si = 0; si < sources.length; si++) {
    var src = sources[si];
    try {
      if (!fs.existsSync(src.filePath)) continue;
      var _srcSt = fs.statSync(src.filePath);
      if (_srcSt.size > 512 * 1024) continue; // skip > 512 KiB to prevent OOM
      var content = fs.readFileSync(src.filePath, 'utf-8');
      var sections = content.split(/\n{2,}|\n(?=#{1,3} )/);
      for (var ci = 0; ci < sections.length; ci++) {
        var text = sections[ci].trim();
        if (text.length < 40 || text.length > 3000) continue;
        var chunkId = crypto.createHash('md5').update(src.filePath + ':' + ci).digest('hex').slice(0, 16);
        newLines.push(JSON.stringify({
          chunkId: chunkId,
          namespace: 'knowledge:shared',
          text: text,
          metadata: { filePath: src.filePath, label: src.label, chunkIndex: ci }
        }));
      }
    } catch (e) {}
  }

  // Inject monograph graph summary as a knowledge chunk (reads from monograph.db).
  try {
    var mgDbPath = path.join(monomindDir(CWD), 'monograph.db');
    var legacyStats = path.join(monomindDir(CWD), 'graph', 'stats.json');
    var legacyGraph = path.join(monomindDir(CWD), 'graph', 'graph.json');

    var summaryText = null;
    var summaryMeta = {};

    if (fs.existsSync(mgDbPath)) {
      try {
        var sumDb = _openMonographDb();
        if (sumDb) {
          try {
            var nodeC = sumDb.prepare('SELECT COUNT(*) AS c FROM nodes').get().c;
            var edgeC = sumDb.prepare('SELECT COUNT(*) AS c FROM edges').get().c;
            var topNodes = sumDb.prepare(
              'SELECT n.name, n.label, n.file_path, ' +
              '(SELECT COUNT(*) FROM edges WHERE source_id=n.id OR target_id=n.id) AS deg ' +
              'FROM nodes n WHERE n.file_path IS NOT NULL AND n.file_path != "" ORDER BY deg DESC LIMIT 15'
            ).all();
            var typeRows = sumDb.prepare(
              'SELECT label, COUNT(*) AS c FROM nodes GROUP BY label ORDER BY c DESC LIMIT 8'
            ).all();
            var typeStr = typeRows.map(function(r) { return r.label + ':' + r.c; }).join(', ');
            summaryText = [
              'MONOGRAPH KNOWLEDGE GRAPH SUMMARY',
              'Source: monograph.db | Nodes: ' + nodeC + ' | Edges: ' + edgeC,
              '',
              'TOP GOD NODES (highest connectivity — start exploration here):',
              topNodes.map(function(n) {
                return '  ' + n.name + ' [' + n.label + '] — ' + (n.file_path || '') + ' (degree: ' + n.deg + ')';
              }).join('\n'),
              '',
              'NODE TYPE DISTRIBUTION: ' + typeStr,
              '',
              'Before grepping or globbing, prefer:',
              '  mcp__monomind__monograph_brief({ task: "<your task>" }) — entry points, callers, tests and blast radius',
              '  mcp__monomind__monograph_query({ q: "<symbol|keyword>" }) — BM25 search with file:line',
              '  mcp__monomind__monograph_impact({ name: "<file>" }) — upstream + downstream blast radius',
            ].join('\n');
            summaryMeta = { label: 'monograph-graph-summary', source: 'monograph.db', nodes: nodeC, edges: edgeC };
          } catch (e) { /* keep summaryText if partial */ }
        }
      } catch (e) { /* fall through to legacy */ }
    }

    if (!summaryText && fs.existsSync(legacyStats) && fs.existsSync(legacyGraph)) {
      try {
        var lStats = JSON.parse(fs.readFileSync(legacyStats, 'utf-8'));
        var lGraphStat = fs.statSync(legacyGraph);
        if (lGraphStat.size < 10 * 1024 * 1024) {
          var lGraph = JSON.parse(fs.readFileSync(legacyGraph, 'utf-8'));
          var lNodes = Array.isArray(lGraph.nodes) ? lGraph.nodes : [];
          summaryText = 'MONOGRAPH KNOWLEDGE GRAPH SUMMARY (legacy JSON)\n' +
            'Nodes: ' + (lStats.nodes || lNodes.length) + ' | Edges: ' + (lStats.edges || 0) + '\n' +
            'Use mcp__monomind__monograph_brief to find files relevant to your task.';
          summaryMeta = { label: 'monograph-graph-summary', source: 'legacy-json', builtAt: lStats.builtAt };
        }
      } catch (e) { /* ignore */ }
    }

    if (summaryText) {
      var chunkId2 = crypto.createHash('md5').update('monograph-graph-summary').digest('hex').slice(0, 16);
      newLines.push(JSON.stringify({
        chunkId: chunkId2,
        namespace: 'knowledge:shared',
        text: summaryText,
        metadata: summaryMeta
      }));
    }
  } catch (e) { /* graph not available yet */ }

  try {
    // Same torn-read hazard as trigger-index.json above — atomic write.
    atomicWriteFileSync(chunksFile, newLines.length > 0 ? newLines.join('\n') + '\n' : '', 'utf-8');
    atomicWriteFileSync(hashFile, contentHash, 'utf-8');
  } catch (e) {}
  return newLines.length;
}

module.exports = {
  safeRequire,
  _triggerExtractYamlValue,
  _triggerFinalize,
  _triggerExtractFromFrontmatter,
  _triggerCollectMdFiles,
  _triggerBuildIndex,
  scanMicroAgentTriggers,
  _buildKnowledgeSearchFn,
  _autoIndexKnowledge,
};
