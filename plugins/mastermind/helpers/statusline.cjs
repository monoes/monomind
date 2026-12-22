#!/usr/bin/env node
/**
 * Monomind V1 Statusline Generator (Optimized)
 * Displays real-time v1 implementation progress and system status
 *
 * Usage: node statusline.cjs [--json] [--compact]
 *
 * Performance notes:
 * - Single git execSync call (combines branch + status + upstream)
 * - No recursive file reading (only stat/readdir, never read test contents)
 * - No ps aux calls (uses process.memoryUsage() + file-based metrics)
 * - Strict 2s timeout on all execSync calls
 * - Shared settings cache across functions
 * - git/sqlite3/curl/npm results cached in .monomind/cache/statusline.json (#429)
 */

/* eslint-disable @typescript-eslint/no-var-requires */
const { claudeDir, monomindDir, swarmDir } = require('./utils/setup-dir.cjs');
const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');
const os = require('os');
const { claudeProjectDir, cleanEntries } = require('./utils/fs-helpers.cjs');
const { createSegmentCache } = require('./utils/statusline-cache.cjs');
const { NO_HOST, readHostInput } = require('./utils/statusline-stdin.cjs');

// Model, session cost and context % as the host CLI reports them on stdin.
let host = NO_HOST;

// Configuration
const CONFIG = {
  maxAgents: 15,
};

const CWD = process.env.CLAUDE_PROJECT_DIR || process.cwd();

// Segments that spawn a process (git, sqlite3, curl, npm) are cached per
// project with these TTLs, so a warm render is file reads + formatting (#429).
const cached = createSegmentCache(path.join(monomindDir(CWD), 'cache', 'statusline.json'));
const TTL = { git: 5000, counts: 30000, slow: 10 * 60 * 1000 };

// Read monomind version — check global install first, then CWD package.json
function getVersion() {
  // 1. Monomind global install: script lives at <install>/packages/@monomind/cli/dist/src/init/
  //    or user project:           .claude/helpers/statusline.cjs
  //    Walk up to find a monomind package.json (has "name":"monomind" or "@monomind/cli")
  const scriptDir = path.dirname(__filename);
  const walkCandidates = [
    path.join(scriptDir, '..', '..', 'package.json'),          // dist/src -> @monomind/cli
    path.join(scriptDir, '..', '..', '..', 'package.json'),    // -> monomind umbrella
    path.join(scriptDir, '..', '..', '..', '..', 'package.json'),
  ];
  for (const p of walkCandidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (pkg.version && (pkg.name === 'monomind' || pkg.name === '@monomind/cli' || pkg.name === '@monoes/monomindcli' || (pkg.name || '').startsWith('@monomind'))) {
        return `v${pkg.version}`;
      }
    } catch { /* ignore */ }
  }
  // 2. Fallback: npm global prefix. Layout differs by platform — npm puts
  // global packages directly under <prefix>/node_modules on Windows, but
  // under <prefix>/lib/node_modules on macOS/Linux. Checking only the Unix
  // shape meant this fallback silently failed on every Windows install,
  // always landing on the hardcoded placeholder below regardless of the
  // actual installed version.
  try {
    const { execSync } = require('child_process');
    const prefix = execSync('npm config get prefix', { encoding: 'utf-8', timeout: 2000 }).trim();
    // #368: the CLI also ships as @monoes/monomindcli (installed on its own,
    // or nested under the monomind umbrella).
    const prefixCandidates = [];
    for (const root of [path.join(prefix, 'node_modules'), path.join(prefix, 'lib', 'node_modules')]) { // Windows, macOS/Linux
      prefixCandidates.push(
        path.join(root, 'monomind', 'package.json'),
        path.join(root, '@monoes', 'monomindcli', 'package.json'),
        path.join(root, 'monomind', 'node_modules', '@monoes', 'monomindcli', 'package.json'),
      );
    }
    for (const p of prefixCandidates) {
      try {
        const pkg = JSON.parse(fs.readFileSync(p, 'utf-8'));
        if (pkg.version) return `v${pkg.version}`;
      } catch { /* try next candidate */ }
    }
  } catch { /* ignore */ }
  // 3. Ask the CLI itself (nvm/volta/pnpm layouts the paths above miss).
  try {
    const out = execSync('monomind --version', { encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/v?(\d+\.\d+\.\d+[\w.-]*)/);
    if (m) return `v${m[1]}`;
  } catch { /* not on PATH */ }
  // Unknown — show no version rather than a made-up one (#368).
  return '';
}
const VERSION = cached('version', TTL.slow, getVersion);

// ANSI colors
const c = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[0;31m',
  green: '\x1b[0;32m',
  yellow: '\x1b[0;33m',
  blue: '\x1b[0;34m',
  purple: '\x1b[0;35m',
  cyan: '\x1b[0;36m',
  brightRed: '\x1b[1;31m',
  brightGreen: '\x1b[1;32m',
  brightYellow: '\x1b[1;33m',
  brightBlue: '\x1b[1;34m',
  brightPurple: '\x1b[1;35m',
  brightCyan: '\x1b[1;36m',
  brightWhite: '\x1b[1;37m',
};

// Safe execSync with strict timeout (returns empty string on failure)
function safeExec(cmd, timeoutMs = 2000) {
  try {
    return execSync(cmd, {
      encoding: 'utf-8',
      timeout: timeoutMs,
      stdio: ['pipe', 'pipe', 'pipe'],
      // #681: read-only polling must not take .git/index.lock (a kill leaves it stale)
      env: Object.assign({}, process.env, { GIT_OPTIONAL_LOCKS: '0' }),
    }).trim();
  } catch {
    return '';
  }
}

// Safe JSON file reader (returns null on failure)
function readJSON(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    }
  } catch { /* ignore */ }
  return null;
}


// Safe file stat (returns null on failure)
function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch { /* ignore */ }
  return null;
}

// Shared settings cache — read once, used by multiple functions
let _settingsCache = undefined;
function getSettings() {
  if (_settingsCache !== undefined) return _settingsCache;
  _settingsCache = readJSON(path.join(claudeDir(CWD), 'settings.json'))
                || readJSON(path.join(claudeDir(CWD), 'settings.local.json'))
                || null;
  return _settingsCache;
}

// Project identifier — github owner/repo from git remote, else folder name
function getProjectName() {
  try {
    const remote = cached('gitRemote', TTL.slow, () => safeExec('git remote get-url origin 2>/dev/null', 2000)).trim();
    if (remote) {
      const m = remote.match(/[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
      if (m) return `${m[1]}/${m[2]}`;
    }
  } catch { /* ignore */ }
  return path.basename(CWD);
}

// ─── Data Collection (all pure-Node.js or single-exec) ──────────

// Get all git info in ONE shell call (cached for TTL.git)
function getGitInfo() {
  return cached('git', TTL.git, readGitInfo);
}

function readGitInfo() {
  const result = {
    name: 'user', gitBranch: '', modified: 0, untracked: 0,
    staged: 0, ahead: 0, behind: 0,
  };

  // Single shell: get user.name, branch, porcelain status, and upstream diff
  const script = [
    'git config user.name 2>/dev/null || echo user',
    'echo "---SEP---"',
    'git branch --show-current 2>/dev/null',
    'echo "---SEP---"',
    'git status --porcelain 2>/dev/null',
    'echo "---SEP---"',
    'git rev-list --left-right --count HEAD...@{upstream} 2>/dev/null || echo "0 0"',
  ].join('; ');

  const raw = safeExec(`sh -c '${script}'`, 3000);
  if (!raw) return result;

  const parts = raw.split('---SEP---').map(s => s.trim());
  if (parts.length >= 4) {
    result.name = parts[0] || 'user';
    result.gitBranch = parts[1] || '';

    // Parse porcelain status
    if (parts[2]) {
      for (const line of parts[2].split('\n')) {
        if (!line || line.length < 2) continue;
        const x = line[0], y = line[1];
        if (x === '?' && y === '?') { result.untracked++; continue; }
        if (x !== ' ' && x !== '?') result.staged++;
        if (y !== ' ' && y !== '?') result.modified++;
      }
    }

    // Parse ahead/behind
    const ab = (parts[3] || '0 0').split(/\s+/);
    result.ahead = parseInt(ab[0]) || 0;
    result.behind = parseInt(ab[1]) || 0;
  }

  return result;
}

// Normalise a model ID string to a short display name
function modelLabel(id) {
  // Derive the version from the id (claude-sonnet-5 -> "Sonnet 5", claude-opus-4-6 -> "Opus 4.6")
  // instead of assuming every sonnet/opus id is one fixed release.
  const m = id.match(/(fable|opus|sonnet|haiku)(?:-(\d+)(?:-(\d{1,2}))?(?!\d))?/);
  if (m) {
    const family = m[1][0].toUpperCase() + m[1].slice(1);
    if (!m[2]) return family;
    return family + ' ' + (m[3] ? m[2] + '.' + m[3] : m[2]);
  }
  return id.split('-').slice(1, 3).join(' ');
}

// Read the last assistant model from the most recent session JSONL.
// Claude Code writes each assistant turn to ~/.claude/projects/<escaped-cwd>/<uuid>.jsonl
// with a "message.model" field — this is the most accurate live source and
// correctly reflects /model session overrides.
function getModelFromSessionJSONL() {
  try {
    const projectsDir = claudeProjectDir(CWD);
    if (!fs.existsSync(projectsDir)) return null;

    // Most recently modified JSONL = current (or latest) session
    const files = cleanEntries(projectsDir, f => f.endsWith('.jsonl'))
      .map(f => ({ f, mt: (() => { try { return fs.statSync(path.join(projectsDir, f)).mtimeMs; } catch { return 0; } })() }))
      .sort((a, b) => b.mt - a.mt);
    if (files.length === 0) return null;

    const sessionFile = path.join(projectsDir, files[0].f);
    // Guard against OOM: skip session files larger than 10 MB
    try { if (fs.statSync(sessionFile).size > 10 * 1024 * 1024) return null; } catch { return null; }
    const raw = fs.readFileSync(sessionFile, 'utf-8');
    const lines = raw.split('\n').filter(Boolean);

    // Scan from the end to find the most recent assistant model
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const entry = JSON.parse(lines[i]);
        const model = entry?.message?.model || entry?.model;
        if (model && typeof model === 'string' && model.startsWith('claude')) {
          return model;
        }
      } catch { /* skip malformed line */ }
    }
  } catch { /* ignore */ }
  return null;
}

// Detect model name from Claude config (pure file reads, no exec)
function getModelName() {
  if (host.model) return host.model;

  // PRIMARY: scan the live session JSONL — reflects /model overrides in real time
  const sessionModel = getModelFromSessionJSONL();
  if (sessionModel) return modelLabel(sessionModel);

  // SECONDARY: ~/.claude.json lastModelUsage for this exact project path
  // (longest-prefix match to avoid short paths like /Users matching first)
  try {
    const claudeConfig = readJSON(path.join(os.homedir(), '.claude.json'));
    if (claudeConfig?.projects) {
      let bestMatch = null;
      let bestLen = -1;
      for (const [projectPath, projectConfig] of Object.entries(claudeConfig.projects)) {
        if (CWD === projectPath || CWD.startsWith(projectPath + '/')) {
          if (projectPath.length > bestLen) {
            bestLen = projectPath.length;
            bestMatch = projectConfig;
          }
        }
      }
      if (bestMatch?.lastModelUsage) {
        const usage = bestMatch.lastModelUsage;
        const ids = Object.keys(usage);
        if (ids.length > 0) {
          let bestId = ids[ids.length - 1];
          let bestTokens = -1;
          for (const id of ids) {
            const e = usage[id] || {};
            const tokens = (e.inputTokens || 0) + (e.outputTokens || 0);
            if (tokens > bestTokens) { bestTokens = tokens; bestId = id; }
          }
          return modelLabel(bestId);
        }
      }
    }
  } catch { /* ignore */ }

  // TERTIARY: settings.json model field (configured default, not live session).
  const settings = getSettings();
  if (settings?.model) return modelLabel(settings.model);

  // QUATERNARY: read ANTHROPIC_MODEL or CLAUDE_MODEL env var (set by the CLI at launch)
  const envModel = process.env.ANTHROPIC_MODEL || process.env.CLAUDE_MODEL || process.env.MODEL;
  if (envModel && envModel.startsWith('claude')) return modelLabel(envModel);

  // QUINARY: current model from the model ID in the env injected by Claude Code itself
  const claudeModel = process.env.CLAUDE_CODE_MODEL;
  if (claudeModel) return modelLabel(claudeModel);

  return 'Sonnet 5'; // known current default rather than the generic "Claude Code"
}

// Get learning stats from memory database (pure stat calls)
function getLearningStats() {
  const memoryPaths = [
    path.join(swarmDir(CWD), 'memory.db'),
    path.join(monomindDir(CWD), 'memory.db'),
    path.join(claudeDir(CWD), 'memory.db'),
    path.join(CWD, 'data', 'memory.db'),
    path.join(CWD, '.lancedb', 'memory.db'),
  ];

  for (const dbPath of memoryPaths) {
    const stat = safeStat(dbPath);
    if (stat) {
      const sizeKB = stat.size / 1024;
      const patterns = Math.floor(sizeKB / 2);
      return {
        patterns,
        sessions: Math.max(1, Math.floor(patterns / 10)),
      };
    }
  }

  // Check session files count
  let sessions = 0;
  try {
    const sessDir = path.join(claudeDir(CWD), 'sessions');
    if (fs.existsSync(sessDir)) {
      sessions = cleanEntries(sessDir, f => f.endsWith('.json')).length;
    }
  } catch { /* ignore */ }

  return { patterns: 0, sessions };
}

// progress from metrics files (pure file reads)
function getv1Progress() {
  const learning = getLearningStats();
  const totalDomains = 5;

  const dddData = readJSON(path.join(monomindDir(CWD), 'metrics', 'ddd-progress.json'));
  let dddProgress = dddData?.progress || 0;
  let domainsCompleted = Math.min(5, Math.floor(dddProgress / 20));

  if (dddProgress === 0 && learning.patterns > 0) {
    if (learning.patterns >= 500) domainsCompleted = 5;
    else if (learning.patterns >= 200) domainsCompleted = 4;
    else if (learning.patterns >= 100) domainsCompleted = 3;
    else if (learning.patterns >= 50) domainsCompleted = 2;
    else if (learning.patterns >= 10) domainsCompleted = 1;
    dddProgress = Math.floor((domainsCompleted / totalDomains) * 100);
  }

  return {
    domainsCompleted, totalDomains, dddProgress,
    patternsLearned: learning.patterns,
    sessionsCompleted: learning.sessions,
  };
}

// Security status (pure file reads)
function getSecurityStatus() {
  const auditData = readJSON(path.join(monomindDir(CWD), 'security', 'audit-status.json'));
  if (auditData) {
    const auditDate = auditData.lastAudit || auditData.lastScan;
    if (!auditDate) {
      // No audit has ever run — show as pending, not stale
      return { status: 'PENDING', cvesFixed: 0, totalCves: 0 };
    }
    const auditAge = Date.now() - new Date(auditDate).getTime();
    const isStale = auditAge > 7 * 24 * 60 * 60 * 1000;
    return {
      status: isStale ? 'STALE' : (auditData.status || 'PENDING'),
      cvesFixed: auditData.cvesFixed || 0,
      totalCves: auditData.totalCves || 0,
    };
  }

  let scanCount = 0;
  try {
    const scanDir = path.join(claudeDir(CWD), 'security-scans');
    if (fs.existsSync(scanDir)) {
      scanCount = cleanEntries(scanDir, f => f.endsWith('.json')).length;
    }
  } catch { /* ignore */ }

  return {
    status: scanCount > 0 ? 'SCANNED' : 'NONE',
    cvesFixed: 0,
    totalCves: 0,
  };
}

// Swarm status (pure file reads, NO ps aux)
function getMonoswarmStatus() {
  const staleThresholdMs = 5 * 60 * 1000;
  const agentRegTtlMs = 30 * 60 * 1000; // registration files expire after 30 min
  const now = Date.now();

  // PRIMARY: count live registration files written by SubagentStart hook
  // Each file = one active sub-agent. Stale files (>30 min) are ignored.
  const regDir = path.join(monomindDir(CWD), 'agents', 'registrations');
  if (fs.existsSync(regDir)) {
    try {
      const files = cleanEntries(regDir, f => f.endsWith('.json'));
      const liveCount = files.filter(f => {
        try {
          return (now - fs.statSync(path.join(regDir, f)).mtimeMs) < agentRegTtlMs;
        } catch { return false; }
      }).length;
      if (liveCount > 0) {
        return {
          activeAgents: liveCount,
          maxAgents: CONFIG.maxAgents,
          coordinationActive: true,
        };
      }
    } catch { /* fall through */ }
  }

  // SECONDARY: monoswarm-activity.json refreshed by post-task hook
  const activityData = readJSON(path.join(monomindDir(CWD), 'metrics', 'monoswarm-activity.json'));
  if (activityData?.monoswarm) {
    const updatedAt = activityData.timestamp || activityData.monoswarm.timestamp;
    const age = updatedAt ? now - new Date(updatedAt).getTime() : Infinity;
    if (age < staleThresholdMs) {
      return {
        activeAgents: activityData.monoswarm.agent_count || 0,
        maxAgents: CONFIG.maxAgents,
        coordinationActive: activityData.monoswarm.coordination_active || activityData.monoswarm.active || false,
      };
    }
  }

  return { activeAgents: 0, maxAgents: CONFIG.maxAgents, coordinationActive: false };
}

// System metrics (uses process.memoryUsage() — no shell spawn)
function getSystemMetrics() {
  const memoryMB = Math.floor(process.memoryUsage().heapUsed / 1024 / 1024);
  const learning = getLearningStats();
  const lancedb = getLanceDBStats();

  // Intelligence from learning.json
  const learningData = readJSON(path.join(monomindDir(CWD), 'metrics', 'learning.json'));
  let intelligencePct = 0;
  let contextPct = 0;

  if (learningData?.intelligence?.score !== undefined) {
    intelligencePct = Math.min(100, Math.floor(learningData.intelligence.score));
  } else {
    // Use actual vector/entry counts — 2000 entries = 100%
    const fromPatterns = learning.patterns > 0 ? Math.min(100, Math.floor(learning.patterns / 20)) : 0;
    const fromVectors = lancedb.vectorCount > 0 ? Math.min(100, Math.floor(lancedb.vectorCount / 20)) : 0;
    intelligencePct = Math.max(fromPatterns, fromVectors);
  }

  // Maturity fallback (pure fs checks, no git exec)
  if (intelligencePct === 0) {
    let score = 0;
    if (fs.existsSync(path.join(claudeDir(CWD)))) score += 15;
    const srcDirs = ['src', 'lib', 'app', 'packages', 'v1'];
    for (const d of srcDirs) { if (fs.existsSync(path.join(CWD, d))) { score += 15; break; } }
    const testDirs = ['tests', 'test', '__tests__', 'spec'];
    for (const d of testDirs) { if (fs.existsSync(path.join(CWD, d))) { score += 10; break; } }
    const cfgFiles = ['package.json', 'tsconfig.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'];
    for (const f of cfgFiles) { if (fs.existsSync(path.join(CWD, f))) { score += 5; break; } }
    intelligencePct = Math.min(100, score);
  }

  if (learningData?.sessions?.total !== undefined) {
    contextPct = Math.min(100, learningData.sessions.total * 5);
  } else {
    contextPct = Math.min(100, Math.floor(learning.sessions * 5));
  }

  // Sub-agents from file metrics (no ps aux)
  let subAgents = 0;
  const activityData = readJSON(path.join(monomindDir(CWD), 'metrics', 'monoswarm-activity.json'));
  if (activityData?.processes?.estimated_agents) {
    subAgents = activityData.processes.estimated_agents;
  }

  if (host.contextPct !== null) contextPct = host.contextPct;

  return { memoryMB, contextPct, intelligencePct, subAgents };
}

// ADR status (count files only — don't read contents)
function getADRStatus() {
  // Count actual ADR files first — compliance JSON may be stale
  const adrPaths = [
    path.join(CWD, 'packages', 'implementation', 'adrs'),
    path.join(CWD, 'doc', 'adrs'),
    path.join(CWD, 'docs', 'adrs'),
    path.join(monomindDir(CWD), 'adrs'),
  ];

  for (const adrPath of adrPaths) {
    try {
      if (fs.existsSync(adrPath)) {
        const files = cleanEntries(adrPath, f =>
          f.endsWith('.md') && (f.startsWith('ADR-') || f.startsWith('adr-') || /^\d{4}-/.test(f))
        );
        // Report actual count — don't guess compliance without reading files
        return { count: files.length, implemented: files.length, compliance: 0 };
      }
    } catch { /* ignore */ }
  }

  return { count: 0, implemented: 0, compliance: 0 };
}

// Hooks status (shared settings cache)
function getHooksStatus() {
  let enabled = 0;
  let total = 0;
  const settings = getSettings();

  if (settings?.hooks) {
    for (const category of Object.keys(settings.hooks)) {
      const matchers = settings.hooks[category];
      if (!Array.isArray(matchers)) continue;
      for (const matcher of matchers) {
        const hooks = matcher?.hooks;
        if (Array.isArray(hooks)) {
          total += hooks.length;
          enabled += hooks.length;
        }
      }
    }
  }

  try {
    const hooksDir = path.join(claudeDir(CWD), 'hooks');
    if (fs.existsSync(hooksDir)) {
      const hookFiles = cleanEntries(hooksDir, f => f.endsWith('.js') || f.endsWith('.sh')).length;
      total = Math.max(total, hookFiles);
      enabled = Math.max(enabled, hookFiles);
    }
  } catch { /* ignore */ }

  return { enabled, total };
}

// Active agent — reads last routing result persisted by hook-handler
function getActiveAgent() {
  const routeFile = path.join(monomindDir(CWD), 'last-route.json');
  try {
    if (!fs.existsSync(routeFile)) return null;
    const data = JSON.parse(fs.readFileSync(routeFile, 'utf-8'));
    if (!data || !data.agent) return null;

    // Stale after 30 minutes (session likely changed)
    const age = Date.now() - new Date(data.updatedAt || 0).getTime();
    if (age > 30 * 60 * 1000) return null;

    // Prefer display name if set (from load-agent), else format the slug
    const displayName = data.name || data.agent
      .replace(/-/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase());

    return {
      slug: data.agent,
      name: displayName,
      category: data.category || null,
      confidence: data.confidence || 0,
      activated: data.activated || false,   // true = manually loaded extras agent
    };
  } catch { return null; }
}

// LanceDB stats — count real entries, not file-size heuristics
function getLanceDBStats() {
  let vectorCount = 0;
  let dbSizeKB = 0;
  let namespaces = 0;
  let hasHnsw = false;

  // 1. Count real entries from auto-memory-store.json
  const storePath = path.join(monomindDir(CWD), 'data', 'auto-memory-store.json');
  const storeStat = safeStat(storePath);
  if (storeStat) {
    dbSizeKB += storeStat.size / 1024;
    try {
      const store = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
      if (Array.isArray(store)) vectorCount += store.length;
      else if (store?.entries) vectorCount += store.entries.length;
    } catch { /* fall back to size estimate */ }
  }

  // 2. Count entries from ranked-context.json
  const rankedPath = path.join(monomindDir(CWD), 'data', 'ranked-context.json');
  try {
    const ranked = readJSON(rankedPath);
    if (ranked?.entries?.length > vectorCount) vectorCount = ranked.entries.length;
  } catch { /* ignore */ }

  // 3. Add DB file sizes
  const dbFiles = [
    path.join(CWD, 'data', 'memory.db'),
    path.join(monomindDir(CWD), 'memory.db'),
    path.join(swarmDir(CWD), 'memory.db'),
  ];
  for (const f of dbFiles) {
    const stat = safeStat(f);
    if (stat) {
      dbSizeKB += stat.size / 1024;
      namespaces++;
    }
  }

  // 4. Check for graph data
  const graphPath = path.join(CWD, 'data', 'memory.graph');
  const graphStat = safeStat(graphPath);
  if (graphStat) dbSizeKB += graphStat.size / 1024;

  // 5. HNSW index
  const hnswPaths = [
    path.join(swarmDir(CWD), 'hnsw.index'),
    path.join(monomindDir(CWD), 'hnsw.index'),
  ];
  for (const p of hnswPaths) {
    const stat = safeStat(p);
    if (stat) {
      hasHnsw = true;
      break;
    }
  }

  // HNSW is available if memory package is present
  if (!hasHnsw) {
    const memPkgPaths = [
      path.join(CWD, 'packages', '@monoes', 'memory', 'dist'),
      path.join(CWD, 'node_modules', '@monoes', 'memory'),
    ];
    for (const p of memPkgPaths) {
      if (fs.existsSync(p)) { hasHnsw = true; break; }
    }
  }

  return { vectorCount, dbSizeKB: Math.floor(dbSizeKB), namespaces, hasHnsw };
}

// Test stats (count files only — NO reading file contents)
function getTestStats() {
  let testFiles = 0;

  function countTestFiles(dir, depth = 0) {
    if (depth > 6) return;
    try {
      if (!fs.existsSync(dir)) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
          countTestFiles(path.join(dir, entry.name), depth + 1);
        } else if (entry.isFile()) {
          const n = entry.name;
          if (n.includes('.test.') || n.includes('.spec.') || n.includes('_test.') || n.includes('_spec.')) {
            testFiles++;
          }
        }
      }
    } catch { /* ignore */ }
  }

  // Scan all source directories
  for (const d of ['tests', 'test', '__tests__', 'src', 'v1']) {
    countTestFiles(path.join(CWD, d));
  }

  // Estimate ~4 test cases per file (avoids reading every file)
  return { testFiles, testCases: testFiles * 4 };
}

// Integration status (shared settings + file checks)
function getIntegrationStatus() {
  const mcpServers = { total: 0, enabled: 0 };
  const settings = getSettings();

  if (settings?.mcpServers && typeof settings.mcpServers === 'object') {
    const servers = Object.keys(settings.mcpServers);
    mcpServers.total = servers.length;
    mcpServers.enabled = settings.enabledMcpjsonServers
      ? settings.enabledMcpjsonServers.filter(s => servers.includes(s)).length
      : servers.length;
  }

  // Fallback: .mcp.json
  if (mcpServers.total === 0) {
    const mcpConfig = readJSON(path.join(CWD, '.mcp.json'))
                   || readJSON(path.join(os.homedir(), '.claude', 'mcp.json'));
    if (mcpConfig?.mcpServers) {
      const s = Object.keys(mcpConfig.mcpServers);
      mcpServers.total = s.length;
      mcpServers.enabled = s.length;
    }
  }

  const hasDatabase = [path.join(swarmDir(CWD), 'memory.db'), path.join(monomindDir(CWD), 'memory.db'),
    path.join(CWD, 'data/memory.db')].some(p => fs.existsSync(p));
  const hasApi = !!(process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY);

  return { mcpServers, hasDatabase, hasApi };
}

// Session stats (pure file reads)
function getSessionStats() {
  for (const p of [path.join(monomindDir(CWD), 'session.json'), path.join(CWD, '.claude/session.json')]) {
    const data = readJSON(p);
    if (data?.startTime) {
      const diffMs = Date.now() - new Date(data.startTime).getTime();
      const mins = Math.floor(diffMs / 60000);
      const duration = mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h${mins % 60}m`;
      return { duration };
    }
  }
  return { duration: '' };
}

// ─── Extended 256-color palette ─────────────────────────────────
const x = {
  // Backgrounds (used sparingly for labels)
  bgPurple:   '\x1b[48;5;55m',
  bgTeal:     '\x1b[48;5;23m',
  bgReset:    '\x1b[49m',
  // Foregrounds
  purple:     '\x1b[38;5;141m',   // soft lavender-purple (brand)
  violet:     '\x1b[38;5;99m',    // deeper purple
  teal:       '\x1b[38;5;51m',    // bright teal
  mint:       '\x1b[38;5;120m',   // soft green
  gold:       '\x1b[38;5;220m',   // warm gold
  orange:     '\x1b[38;5;208m',   // alert orange
  coral:      '\x1b[38;5;203m',   // error red-pink
  sky:        '\x1b[38;5;117m',   // soft blue
  rose:       '\x1b[38;5;218m',   // warm pink
  slate:      '\x1b[38;5;245m',   // neutral grey
  white:      '\x1b[38;5;255m',   // bright white
  green:      '\x1b[38;5;82m',    // vivid green
  red:        '\x1b[38;5;196m',   // vivid red
  yellow:     '\x1b[38;5;226m',   // vivid yellow
  // Shared
  bold:  '\x1b[1m',
  dim:   '\x1b[2m',
  reset: '\x1b[0m',
};

// ── Helpers ──────────────────────────────────────────────────────

// Block progress bar: ▰▰▰▱▱  (5 blocks)
function blockBar(current, total, width = 5) {
  const filled = Math.min(width, Math.round((current / Math.max(total, 1)) * width));
  return '\u25B0'.repeat(filled) + `${x.slate}\u25B1${x.reset}`.repeat(width - filled);
}

// Health dot: ● colored by status
function dot(ok) {
  if (ok === 'good')    return `${x.green}●${x.reset}`;
  if (ok === 'warn')    return `${x.gold}●${x.reset}`;
  if (ok === 'error')   return `${x.coral}●${x.reset}`;
  return `${x.slate}●${x.reset}`;   // 'none'
}

// Pill badge: [ LABEL ] with background
function badge(label, color) {
  return `${color}[${label}]${x.reset}`;
}

// Divider character
const DIV = `${x.slate}│${x.reset}`;
const SEP = `${x.slate}──────────────────────────────────────────────────────${x.reset}`;

// Pct → color
function pctColor(pct) {
  if (pct >= 75) return x.green;
  if (pct >= 40) return x.gold;
  if (pct > 0)   return x.orange;
  return x.slate;
}

// Security status → label + color
function secBadge(status) {
  if (status === 'CLEAN')       return { label: '✔ CLEAN',   col: x.green };
  if (status === 'STALE')       return { label: '⟳ STALE',   col: x.gold };
  if (status === 'IN_PROGRESS') return { label: '⟳ RUNNING', col: x.sky };
  if (status === 'SCANNED')     return { label: '✔ SCANNED', col: x.mint };
  if (status === 'PENDING')     return { label: '⏸ PENDING', col: x.gold };
  return { label: '✖ NONE', col: x.slate };
}

// ── Knowledge & trigger stats (Tasks 28 + 32) ────────────────────
function getKnowledgeStats() {
  const chunksPath = path.join(monomindDir(CWD), 'knowledge', 'chunks.jsonl');
  const skillsPath = path.join(monomindDir(CWD), 'skills.jsonl');
  let chunks = 0, skills = 0;
  try {
    if (fs.existsSync(chunksPath)) {
      chunks = fs.readFileSync(chunksPath, 'utf-8').split('\n').filter(Boolean).length;
    }
  } catch { /* ignore */ }
  try {
    if (fs.existsSync(skillsPath)) {
      skills = fs.readFileSync(skillsPath, 'utf-8').split('\n').filter(Boolean).length;
    }
  } catch { /* ignore */ }
  return { chunks, skills };
}

function getTriggerStats() {
  const indexPath = path.join(monomindDir(CWD), 'trigger-index.json');
  try {
    if (!fs.existsSync(indexPath)) return { triggers: 0, agents: 0 };
    const raw = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    const idx = raw.index || raw;
    const triggers = Object.keys(idx).length;
    const agents = Object.values(idx).flat().length;
    return { triggers, agents };
  } catch { return { triggers: 0, agents: 0 }; }
}

// Hook latency — surface slow per-prompt hooks in the statusline.
function getHookLatency() {
  const p = path.join(monomindDir(CWD), 'metrics', 'hook-latency.json');
  try {
    if (!fs.existsSync(p)) return null;
    const d = JSON.parse(fs.readFileSync(p, 'utf-8'));
    const perPrompt = ['route'];
    let totalMs = 0; let count = 0;
    for (const h of perPrompt) {
      if (d[h] && d[h].mean) { totalMs += d[h].mean; count++; }
    }
    if (count === 0) return null;
    let slowest = null;
    for (const k of Object.keys(d)) {
      if (k === 'lastUpdated' || !d[k] || typeof d[k] !== 'object') continue;
      if (!slowest || d[k].mean > slowest.mean) slowest = { name: k, mean: d[k].mean };
    }
    return { perPromptMs: totalMs, slowest: slowest };
  } catch { return null; }
}

// Graph usage telemetry — counts ALL graph wins (MCP calls + silent assists)
// vs greps that got no graph help.
function getGraphUsage() {
  const usagePath = path.join(monomindDir(CWD), 'metrics', 'graph-usage.json');
  try {
    if (!fs.existsSync(usagePath)) return null;
    const d = JSON.parse(fs.readFileSync(usagePath, 'utf-8'));
    const graphWins = (d.monograph_call || 0) + (d.preresolve_hit || 0)
                    + (d.graph_assist_search || 0) + (d.graph_assist_neighbors || 0);
    const searches = (d.grep_call || 0) + (d.glob_call || 0)
                   + (d.bash_grep_call || 0) + (d.bash_find_call || 0);
    const total = graphWins + searches + (d.preresolve_miss || 0);
    if (total === 0) return null;
    return { graphWins: graphWins, searches: searches, pct: Math.round((graphWins / total) * 100), hints: d.graph_assist_search || 0 };
  } catch { return null; }
}

// Graph freshness — compare last build time vs commits since
function getGraphFreshness() {
  const lockPath = path.join(monomindDir(CWD), 'graph', '.rebuild-lock');
  const dbPath   = path.join(monomindDir(CWD), 'monograph.db');
  let buildMs = 0;
  try {
    const lockStat = safeStat(lockPath);
    const dbStat   = safeStat(dbPath);
    buildMs = Math.max(lockStat?.mtimeMs || 0, dbStat?.mtimeMs || 0);
  } catch { /* ignore */ }
  if (!buildMs) return { commitsBehind: -1, stale: true, fresh: false };
  const buildIso = new Date(buildMs).toISOString();
  const out = cached('graphCommitsSince', TTL.counts, () => safeExec(`git rev-list --count --since='${buildIso}' HEAD 2>/dev/null`, 1500));
  const commitsBehind = parseInt(out, 10) || 0;
  return { commitsBehind, stale: commitsBehind > 5, fresh: commitsBehind === 0 };
}

// Active loops — scan .monomind/loops/*.json, skip stale (>6h)
function getLoopStatus() {
  const loopsDir = path.join(monomindDir(CWD), 'loops');
  if (!fs.existsSync(loopsDir)) return { count: 0, loops: [] };
  const STALE_MS = 6 * 60 * 60 * 1000;
  const now = Date.now();
  const loops = [];
  try {
    const files = cleanEntries(loopsDir, f =>
      f.endsWith('.json') && !f.includes('-hil') && !f.endsWith('.stop'));
    for (const f of files) {
      const d = readJSON(path.join(loopsDir, f));
      if (!d || !d.command) continue;
      const last = d.lastRunAt || d.nextRunAt || d.startedAt || 0;
      if (last && (now - last) > STALE_MS) continue;
      loops.push({
        cmd: String(d.command).replace(/^\//,''),
        type: d.type || 'repeat',
        rep: d.currentRep || 0,
        max: d.maxReps || 0,
        status: d.status || 'running',
      });
    }
  } catch { /* ignore */ }
  return { count: loops.length, loops };
}

// HIL pending — count <id>-hil.md files with no human response yet
function getHILPending() {
  const loopsDir = path.join(monomindDir(CWD), 'loops');
  if (!fs.existsSync(loopsDir)) return { pending: 0 };
  let pending = 0;
  try {
    const files = cleanEntries(loopsDir, f => f.endsWith('-hil.md'));
    for (const f of files) {
      try {
        const txt = fs.readFileSync(path.join(loopsDir, f), 'utf-8');
        const answered = /^[ \t]*>[ \t]+\S/m.test(txt);
        if (!answered) pending++;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return { pending };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// #573: a runtime.json pid counts only while it is still the process that
// wrote the record — its recorded start time (pidStart, Linux) must match.
function isRecordedPidAlive(pid, pidStart) {
  if (!isPidAlive(pid)) return false;
  if (typeof pidStart !== 'string' || !pidStart.startsWith('linux:')) return true;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return pidStart.endsWith(`:${start}`);
  } catch {
    return true;
  }
}

// Active org runs — scan .monomind/orgs/*/runtime.json (Org Runtime v2)
// and fallback to .monomind/orgs/*/runs/*.jsonl / <runId>/bus.jsonl.
function getActiveOrgs() {
  // Try git-common-dir path first (mastermind orgs store run files there)
  let orgsDir = path.join(monomindDir(CWD), 'orgs');
  try {
    const gitCommon = cached('gitCommonDir', TTL.slow, () => safeExec('git rev-parse --git-common-dir 2>/dev/null', 1000));
    if (gitCommon) {
      const candidate = path.isAbsolute(gitCommon)
        ? path.join(gitCommon, 'monomind', 'orgs')
        : path.join(CWD, gitCommon, 'monomind', 'orgs');
      if (fs.existsSync(candidate)) orgsDir = candidate;
    }
  } catch { /* use default */ }
  if (!fs.existsSync(orgsDir)) return { count: 0, orgs: [] };
  const STALE_MS = 10 * 60 * 1000; // 10 min
  const now = Date.now();
  const active = [];
  try {
    const orgNames = fs.readdirSync(orgsDir).filter(f => !f.startsWith('.'));
    for (const orgName of orgNames.slice(0, 20)) {
      const orgPath = path.join(orgsDir, orgName);
      const runtimePath = path.join(orgPath, 'runtime.json');
      // 1) Org Runtime v2: runtime.json is authoritative
      if (fs.existsSync(runtimePath)) {
        try {
          const stat = safeStat(runtimePath);
          const age = stat ? now - stat.mtimeMs : 0;
          const data = readJSON(runtimePath);
          if (data && typeof data === 'object') {
            const isRunning = data.status === 'running' && (typeof data.pid === 'number' ? isRecordedPidAlive(data.pid, data.pidStart) : age < STALE_MS);
            if (isRunning || age < STALE_MS) {
              active.push({
                name: orgName,
                runId: typeof data.run === 'string' ? data.run : 'active',
                ageMs: age,
                running: isRunning,
              });
              continue;
            }
          }
        } catch { /* fallback to directory scan */ }
      }

      // 2) Fallback: scan runs/ or <runId>/bus.jsonl
      const runsDir = path.join(orgPath, 'runs');
      const scanDir = fs.existsSync(runsDir) ? runsDir : orgPath;
      try {
        const files = cleanEntries(scanDir, f => f.endsWith('.jsonl') || f.endsWith('bus.jsonl'));
        if (!files.length) continue;
        files.sort();
        const latest = files[files.length - 1];
        const stat = safeStat(path.join(scanDir, latest));
        if (!stat) continue;
        const age = now - stat.mtimeMs;
        if (age < STALE_MS) {
          let isRunning = true;
          try {
            const MAX_RUN = 512 * 1024; // 512 KiB
            if (stat.size <= MAX_RUN) {
              const raw = fs.readFileSync(path.join(scanDir, latest), 'utf-8');
              const lines = raw.trim().split('\n').filter(Boolean);
              if (lines.length) {
                const lastEv = JSON.parse(lines[lines.length - 1]);
                if (lastEv.type === 'run:complete' || lastEv.type === 'org:complete' || (lastEv.type === 'status' && lastEv.msg === 'org stopped')) isRunning = false;
              }
            }
          } catch { /* treat as running */ }
          active.push({ name: orgName, runId: latest.replace('.jsonl', '').replace('/bus', ''), ageMs: age, running: isRunning });
        }
      } catch { /* skip */ }
    }
  } catch { /* ignore */ }
  return { count: active.length, orgs: active };
}

// Monograph knowledge graph stats
// Sources, in priority order:
//   1. .monomind/graph/stats.json     — explicit cached stats
//   2. .monomind/monograph.db         — live SQLite (read counts via sqlite3)
//   3. .monomind/graph/graph.json     — legacy JSON dump
function getMonographStats() {
  const statsPath = path.join(monomindDir(CWD), 'graph', 'stats.json');
  const dbPath    = path.join(monomindDir(CWD), 'monograph.db');
  const graphPath = path.join(monomindDir(CWD), 'graph', 'graph.json');

  try {
    const s = readJSON(statsPath);
    if (s && s.nodes !== undefined) return { nodes: s.nodes, edges: s.edges || 0, exists: true };
  } catch { /* ignore */ }

  try {
    if (fs.existsSync(dbPath)) {
      // Use spawnSync array args to prevent shell injection via dbPath (CWD-derived)
      const out = cached('monographCounts', TTL.counts, () => {
        const result = spawnSync(
          'sqlite3',
          [dbPath, 'SELECT (SELECT COUNT(*) FROM nodes), (SELECT COUNT(*) FROM edges);'],
          { encoding: 'utf-8', timeout: 1000 }
        );
        return (result.stdout || '').trim();
      });
      if (out) {
        const [n, e] = out.split('|').map(v => parseInt(v, 10) || 0);
        if (n > 0) return { nodes: n, edges: e, exists: true };
      }
    }
  } catch { /* ignore */ }

  try {
    const stat = safeStat(graphPath);
    if (stat && stat.size < 10 * 1024 * 1024) {
      const g = JSON.parse(fs.readFileSync(graphPath, 'utf-8'));
      const nodes = Array.isArray(g.nodes) ? g.nodes.length : 0;
      const edges = (Array.isArray(g.edges) ? g.edges : (Array.isArray(g.links) ? g.links : [])).length;
      return { nodes, edges, exists: true };
    }
  } catch { /* ignore */ }
  return { nodes: 0, edges: 0, exists: false };
}

// Document / knowledge stats — docs indexed + chunks + memory entries
function getDocStats() {
  const docPath    = path.join(monomindDir(CWD), 'knowledge', 'doc-metadata.jsonl');
  const chunksPath = path.join(monomindDir(CWD), 'knowledge', 'chunks.jsonl');
  const memDbPath  = path.join(monomindDir(CWD), 'memory', 'memory.db');
  let docs = 0, chunks = 0, memories = 0, exists = false;
  try {
    const ds = safeStat(docPath);
    if (ds && ds.size > 0) {
      const buf = fs.readFileSync(docPath, 'utf-8');
      docs = buf.split('\n').filter(Boolean).length;
      exists = true;
    }
  } catch { /* ignore */ }
  try {
    const cs = safeStat(chunksPath);
    if (cs && cs.size > 0) {
      const buf = fs.readFileSync(chunksPath, 'utf-8');
      chunks = buf.split('\n').filter(Boolean).length;
      exists = true;
    }
  } catch { /* ignore */ }
  try {
    if (fs.existsSync(memDbPath)) {
      const n = cached('memoryCount', TTL.counts, () => {
        const result = spawnSync('sqlite3', [memDbPath, 'SELECT COUNT(*) FROM memory_entries;'], { encoding: 'utf-8', timeout: 1000 });
        return parseInt((result.stdout || '').trim(), 10) || 0;
      });
      if (n > 0) { memories = n; exists = true; }
    }
  } catch { /* ignore */ }
  return { docs, chunks, memories, exists };
}

function getSIBudget() {
  const SI_LIMIT = 1500;
  const siPath = path.join(CWD, '.agents', 'shared_instructions.md');
  try {
    if (!fs.existsSync(siPath)) return null;
    const len = fs.readFileSync(siPath, 'utf-8').length;
    return { len, pct: Math.round((len / SI_LIMIT) * 100), limit: SI_LIMIT };
  } catch { return null; }
}

// Token cost summary — reads cached .monomind/metrics/token-summary.json (no JSONL scanning).
// Returns null if file absent, stale (cachedAt is not today in UTC), or cost is zero.
// All costs are aggregated across ALL Claude Code projects, not just this repo.
function getTokenCostSummary() {
  const summaryPath = path.join(monomindDir(CWD), 'metrics', 'token-summary.json');
  const d = readJSON(summaryPath);
  if (!d) return null;

  // Staleness guard: only show "today" figures when cachedAt is today (UTC)
  const todayUtc = new Date().toISOString().slice(0, 10); // "YYYY-MM-DD"
  const cachedDate = (d.cachedAt || '').slice(0, 10);
  const isFresh = cachedDate === todayUtc;

  const todayCost  = isFresh ? (d.todayCost  || 0) : 0;
  const monthCost  = d.monthCost  || 0;
  const todayCalls = isFresh ? (d.todayCalls || 0) : 0;

  if (monthCost === 0 && todayCost === 0) return null;

  return { todayCost, monthCost, todayCalls, isFresh };
}

// Budget breach check — read-only comparison of token-summary.json against
// .monomind/budget.json so breached budgets stay visible to the user in the
// statusline after moving [BUDGET_BREACHED] out of model context.
function getBudgetStatus() {
  const summary = getTokenCostSummary();
  if (!summary) return null;
  const b = readJSON(path.join(monomindDir(CWD), 'budget.json'));
  const dailyLimit = (b && b.dailyLimit) || 50;
  const monthlyLimit = (b && b.monthlyLimit) || 1500;
  const dailyPct = Math.round((summary.todayCost / dailyLimit) * 100);
  const monthlyPct = Math.round((summary.monthCost / monthlyLimit) * 100);
  const breached = dailyPct >= 100 || monthlyPct >= 100;
  return {
    todayCost: summary.todayCost,
    monthCost: summary.monthCost,
    dailyLimit,
    monthlyLimit,
    dailyPct,
    monthlyPct,
    breached,
  };
}

function fmtBudgetBreach(budget) {
  if (!budget || !budget.breached) return '';
  const pct = budget.dailyPct >= 100 ? `${budget.dailyPct}%/d` : `${budget.monthlyPct}%/mo`;
  return `${x.coral}${x.bold}⚠ BUDGET ${pct}${x.reset}`;
}

// Format a dollar amount compactly: $0.0023, $1.23, $228.87
function fmtCost(n) {
  if (n >= 100)  return '$' + n.toFixed(0);
  if (n >= 1)    return '$' + n.toFixed(2);
  if (n >= 0.01) return '$' + n.toFixed(3);
  return '$' + n.toFixed(4);
}

// The host's figures as statusline segments; empty without host input.
function hostSegments() {
  const out = [];
  if (host.model) out.push(`${x.violet}${host.model}${x.reset}`);
  if (host.contextPct !== null) {
    const col = host.contextPct >= 80 ? x.coral : host.contextPct >= 60 ? x.gold : x.mint;
    out.push(`${col}ctx ${host.contextPct}%${x.reset}`);
  }
  if (host.costUsd !== null) out.push(`${x.mint}${fmtCost(host.costUsd)} session${x.reset}`);
  return out;
}

// ── Single-line statusline (compact) ─────────────────────────────
function generateStatusline() {
  const git       = getGitInfo();
  const monoswarm     = getMonoswarmStatus();
  const system    = getSystemMetrics();
  const hooks     = getHooksStatus();
  const knowledge = getKnowledgeStats();
  const triggers  = getTriggerStats();
  const parts     = [];

  // Brand + swarm dot
  const monoswarmDot = monoswarm.coordinationActive ? `${x.green}●${x.reset}` : `${x.slate}○${x.reset}`;
  parts.push(`${x.bold}${x.purple}▊ Monomind${x.reset} ${monoswarmDot}`);

  // Git branch + changes (compact)
  if (git.gitBranch) {
    let b = `${x.sky}⎇ ${x.bold}${git.gitBranch}${x.reset}`;
    if (git.staged   > 0) b += ` ${x.green}+${git.staged}${x.reset}`;
    if (git.modified > 0) b += ` ${x.gold}~${git.modified}${x.reset}`;
    if (git.ahead    > 0) b += ` ${x.green}↑${git.ahead}${x.reset}`;
    if (git.behind   > 0) b += ` ${x.coral}↓${git.behind}${x.reset}`;
    parts.push(b);
  }

  parts.push(...hostSegments());

  // Active agent
  const activeAgent = getActiveAgent();
  if (activeAgent) {
    const col  = activeAgent.activated ? x.green : x.sky;
    const icon = activeAgent.activated ? '●' : '→';
    parts.push(`${col}${icon} ${x.bold}${activeAgent.name}${x.reset}`);
  }

  // Active org runs — high signal for users tracking autonomous orgs
  const orgStatus = getActiveOrgs();
  if (orgStatus.count > 0) {
    const runningOrgs = orgStatus.orgs.filter(o => o.running);
    const doneOrgs = orgStatus.orgs.filter(o => !o.running);
    if (runningOrgs.length > 0) {
      const names = runningOrgs.slice(0, 2).map(o => o.name).join(', ');
      parts.push(`${x.green}🏛 ${x.bold}${names}${x.reset}${runningOrgs.length > 2 ? ` +${runningOrgs.length - 2}` : ''}`);
    } else if (doneOrgs.length > 0) {
      parts.push(`${x.slate}🏛 ${doneOrgs[0].name} done${x.reset}`);
    }
  }

  // Intelligence — only show when non-trivial (>15%) to avoid misleading 0%/noise
  const ic = pctColor(system.intelligencePct);
  if (system.intelligencePct > 15) {
    parts.push(`${ic}💡 ${system.intelligencePct}%${x.reset}`);
  }

  // Knowledge chunks (Task 28) — show when populated
  if (knowledge.chunks > 0) {
    parts.push(`${x.teal}📚 ${knowledge.chunks}k${x.reset}`);
  }

  // Triggers (Task 32) — show when populated
  if (triggers.triggers > 0) {
    parts.push(`${x.mint}🎯 ${triggers.triggers}t${x.reset}`);
  }

  // Swarm agents (only when active)
  if (monoswarm.activeAgents > 0) {
    parts.push(`${x.gold}🐝 ${monoswarm.activeAgents}/${monoswarm.maxAgents}${x.reset}`);
  }

  // Hooks
  if (hooks.enabled > 0) {
    parts.push(`${x.mint}⚡ ${hooks.enabled}h${x.reset}`);
  }

  // Token cost — today's spend across all projects (from cached summary).
  // The host's session cost, when given, replaces it.
  const tokenCost = host.costUsd === null ? getTokenCostSummary() : null;
  if (tokenCost) {
    if (tokenCost.isFresh && tokenCost.todayCost > 0) {
      const col = tokenCost.todayCost > 50 ? x.coral : tokenCost.todayCost > 10 ? x.gold : x.mint;
      parts.push(`${col}${fmtCost(tokenCost.todayCost)} today${x.reset}`);
    } else if (tokenCost.monthCost > 0) {
      parts.push(`${x.slate}${fmtCost(tokenCost.monthCost)} mo${x.reset}`);
    }
  }
  const budgetBadge = fmtBudgetBreach(getBudgetStatus());
  if (budgetBadge) parts.push(budgetBadge);

  return parts.join(`  ${DIV}  `);
}

// Neural Control Room liveness. Port comes from .monomind/control.json, written
// by control-start.cjs when it spawns src/ui/server.mjs. No control.json means
// the dashboard was never started in this project — caller hides the row.
function getDashboardHealth() {
  const ctl = readJSON(path.join(monomindDir(CWD), 'control.json'));
  const port = ctl && Number(ctl.port);
  if (!port) return { configured: false, port: 0, frontendUp: false, backendUp: false };
  // One curl, two transfers (curl re-applies -w after each URL/-o pair) — half the
  // process-spawn cost of two calls. The trailing space in '%{http_code} ' is what
  // separates the two codes; without it they'd concatenate into "200401".
  // curl's own --max-time fires before safeExec's outer timeout so a hung server
  // yields curl's clean empty-string failure instead of an execSync kill.
  const out = cached('dashProbe:' + port, TTL.git, () => safeExec(
    "curl -s --max-time 0.4 --connect-timeout 0.2 -w '%{http_code} '"
    + " -o /dev/null http://127.0.0.1:" + port + "/"
    + " -o /dev/null http://127.0.0.1:" + port + "/api/status",
    900,
  ));
  const codes = out.split(' ');
  const back = Number(codes[1]);
  return {
    configured: true,
    port: port,
    // '/' is an open route (server.mjs _OPEN_ROUTES) — a real 200 proves the HTML
    // bundle serves. Must be GET: HEAD / 404s, the handler only matches GET.
    frontendUp: codes[0] === '200',
    // /api/status is auth-gated (401 without a token) — any HTTP status at all
    // proves the process is answering. Mirrors server.mjs's own unauthenticated
    // liveness probe in writeDashboardToken() (fetch + no status check).
    backendUp: back >= 100 && back <= 599,
  };
}

// ── Multi-line dashboard (full mode) ─────────────────────────────
function generateDashboard() {
  const git         = getGitInfo();
  const progress    = getv1Progress();
  const security    = getSecurityStatus();
  const monoswarm       = getMonoswarmStatus();
  const system      = getSystemMetrics();
  const adrs        = getADRStatus();
  const hooks       = getHooksStatus();
  const lancedb     = getLanceDBStats();
  const tests       = getTestStats();
  const session     = getSessionStats();
  const integration = getIntegrationStatus();
  const knowledge   = getKnowledgeStats();
  const triggers    = getTriggerStats();
  const si          = getSIBudget();
  const sec         = secBadge(security.status);
  const activeAgent = getActiveAgent();
  const lines       = [];

  // ── Header: brand + git + model + session ────────────────────
  const monoswarmDot = monoswarm.coordinationActive ? `${x.green}● LIVE${x.reset}` : `${x.slate}○ IDLE${x.reset}`;
  const projName = getProjectName();
  const cwdName = path.basename(CWD);
  let hdr = `${x.bold}${x.purple}▊Monomind${VERSION ? ` ${VERSION}` : ''}${x.reset} ${monoswarmDot} ${x.teal}${x.bold}${projName}${x.reset} ${DIV} ${x.dim}◎${cwdName}${x.reset} ${DIV} ${x.violet}⬡${git.name}${x.reset}`;

  if (git.gitBranch) {
    hdr += ` ${DIV} ${x.sky}⎇${x.bold}${git.gitBranch}${x.reset}`;
    if (git.staged   > 0) hdr += ` ${x.green}+${git.staged}${x.reset}`;
    if (git.modified > 0) hdr += ` ${x.gold}~${git.modified}${x.reset}`;
    if (git.untracked > 0) hdr += ` ${x.slate}?${git.untracked}${x.reset}`;
    if (git.ahead    > 0) hdr += ` ${x.green}↑${git.ahead}${x.reset}`;
    if (git.behind   > 0) hdr += ` ${x.coral}↓${git.behind}${x.reset}`;
  }

  for (const seg of hostSegments()) hdr += ` ${DIV} ${seg}`;
  if (session.duration) hdr += ` ${x.dim}⏱${session.duration}${x.reset}`;

  lines.push(hdr);
  lines.push(SEP);

  // ── Row 1: Active agent + Loop status ────────────────────────
  let agentStr;
  if (activeAgent) {
    const col  = activeAgent.activated ? x.green : x.sky;
    const mark = activeAgent.activated ? `${col}${x.bold}● ACTIVE${x.reset}  ` : '';
    const conf = activeAgent.activated ? '' : `  ${x.slate}${(activeAgent.confidence * 100).toFixed(0)}%${x.reset}`;
    agentStr = `${mark}${col}👤 ${x.bold}${activeAgent.name}${x.reset}${conf}`;
  } else {
    agentStr = `${x.slate}👤 no agent routed${x.reset}`;
  }

  const loopState = getLoopStatus();
  let loopStr;
  if (loopState.count > 0) {
    const parts = loopState.loops.slice(0, 2).map(l => {
      const status = l.status === 'hil:pending'
        ? `${x.coral}⏳ HIL${x.reset}`
        : `${x.green}⟳${x.reset}`;
      const tag = l.type === 'tillend'
        ? `${x.bold}${l.cmd}${x.reset}${x.slate} run ${l.rep}${x.reset}`
        : `${x.bold}${l.cmd}${x.reset}${x.slate} ${l.rep}/${l.max}${x.reset}`;
      return `${status} ${tag}`;
    });
    loopStr = `${x.gold}🔄${x.reset} ${parts.join(`${x.slate}  ·  ${x.reset}`)}`;
    if (loopState.count > 2) loopStr += `${x.slate}  +${loopState.count - 2} more${x.reset}`;
  } else {
    loopStr = `${x.slate}🔄 no active loops${x.reset}`;
  }

  // Hook latency — surface when slow (>500ms per prompt)
  const lat = getHookLatency();
  let latStr = '';
  if (lat && lat.perPromptMs > 500) {
    latStr = ` ${DIV} ${x.coral}⚡${lat.perPromptMs}ms${x.reset}`;
  } else if (lat && lat.perPromptMs > 0) {
    latStr = ` ${DIV} ${x.dim}⚡${lat.perPromptMs}ms${x.reset}`;
  }

  lines.push(`${x.purple}🤖 AGENT${x.reset}  ${agentStr} ${DIV} ${loopStr}${latStr}`);
  lines.push(SEP);

  // ── Row 2: Graph ─────────────────────────────────────────────
  const gf = getMonographStats();
  const freshness = getGraphFreshness();
  let graphStr;
  if (gf.exists) {
    const nodesFmt = gf.nodes >= 1000 ? `${(gf.nodes / 1000).toFixed(0)}k` : `${gf.nodes}`;
    const edgesFmt = gf.edges >= 1000 ? `${(gf.edges / 1000).toFixed(0)}k` : `${gf.edges}`;
    const freshTag = freshness.fresh
      ? `${x.green}●fresh${x.reset}`
      : freshness.stale
        ? `${x.coral}●${freshness.commitsBehind}stale${x.reset}`
        : `${x.gold}●${freshness.commitsBehind}behind${x.reset}`;
    graphStr = `${x.sky}🔗${x.bold}${nodesFmt}${x.reset}${x.slate}n${x.reset} ${x.bold}${edgesFmt}${x.reset}${x.slate}e${x.reset} ${freshTag}`;
  } else {
    graphStr = `${x.slate}🔗no graph${x.reset}`;
  }

  const hil = getHILPending();
  const usage = getGraphUsage();
  let contextLine = `${x.teal}🧠 CONTEXT${x.reset} ${graphStr}`;
  if (usage) {
    const col = usage.pct >= 40 ? x.green : usage.pct >= 15 ? x.gold : x.coral;
    contextLine += ` ${DIV} ${col}📊${usage.pct}%${x.reset}${x.slate}·${100 - usage.pct}%grep${x.reset} ${x.slate}💡${usage.hints} hints${x.reset}`;
  }
  if (hil.pending > 0) {
    contextLine += ` ${DIV} ${x.coral}✨${x.bold}${hil.pending}${x.reset}${x.coral}HIL${x.reset}`;
  }
  const tokenCost = getTokenCostSummary();
  if (tokenCost) {
    if (host.costUsd !== null) {
      // The header carries the session cost; keep only the monthly total here.
      if (tokenCost.monthCost > 0) contextLine += ` ${DIV} ${x.slate}${fmtCost(tokenCost.monthCost)}mo${x.reset}`;
    } else if (tokenCost.isFresh && tokenCost.todayCost > 0) {
      const col = tokenCost.todayCost > 50 ? x.coral : tokenCost.todayCost > 10 ? x.gold : x.mint;
      contextLine += ` ${DIV} ${col}${fmtCost(tokenCost.todayCost)}${x.reset}${x.dim}·${fmtCost(tokenCost.monthCost)}mo${x.reset}`;
    } else if (tokenCost.monthCost > 0) {
      contextLine += ` ${DIV} ${x.slate}${fmtCost(tokenCost.monthCost)}mo${x.reset}`;
    }
  }
  const budgetBadge = fmtBudgetBreach(getBudgetStatus());
  if (budgetBadge) contextLine += ` ${DIV} ${budgetBadge}`;
  lines.push(contextLine);

  // ── Row 3: Docs / knowledge ──────────────────────────────────
  const docStats = getDocStats();
  if (docStats.exists) {
    const parts = [];
    if (docStats.docs > 0) {
      const docFmt = docStats.docs >= 1000 ? `${(docStats.docs / 1000).toFixed(1)}k` : `${docStats.docs}`;
      parts.push(`${x.bold}${docFmt}${x.reset}${x.slate}docs${x.reset}`);
    }
    if (docStats.chunks > 0) parts.push(`${x.bold}${docStats.chunks}${x.reset}${x.slate}chunks${x.reset}`);
    if (docStats.memories > 0) parts.push(`${x.bold}${docStats.memories}${x.reset}${x.slate}mem${x.reset}`);
    // OKF export check
    const okfDir = path.join(monomindDir(CWD), 'exports');
    try {
      if (fs.existsSync(okfDir)) {
        const okfFiles = cleanEntries(okfDir, f => f.endsWith('.md') || f.endsWith('.json'));
        if (okfFiles.length > 0) parts.push(`${x.bold}${okfFiles.length}${x.reset}${x.slate}okf${x.reset}`);
      }
    } catch { /* ignore */ }
    if (parts.length) {
      lines.push(`${x.dim}   📄 ${parts.join(' ')}${x.reset}`);
    }
  }

  // ── Row 4: Active org runs ───────────────────────────────────
  const orgStatus = getActiveOrgs();
  if (orgStatus.count > 0) {
    lines.push(SEP);
    const orgParts = orgStatus.orgs.slice(0, 5).map(o => {
      const ageMin = Math.floor(o.ageMs / 60000);
      const ageFmt = ageMin < 1 ? 'now' : ageMin < 60 ? `${ageMin}m` : `${Math.floor(ageMin / 60)}h`;
      const col = o.running ? x.green : x.slate;
      const dot2 = o.running ? `${x.green}●${x.reset}` : `${x.slate}◌${x.reset}`;
      return `${dot2}${col}${x.bold}${o.name}${x.reset} ${x.dim}${ageFmt}${x.reset}`;
    });
    lines.push(`${x.purple}🏛 ORGS${x.reset}  ${orgParts.join(` ${DIV} `)}`);
  }

  // ── Row: Neural Control Room liveness ────────────────────────
  const dash = getDashboardHealth();
  if (dash.configured) {
    lines.push(SEP);
    const fe = `${dot(dash.frontendUp ? 'good' : 'error')}${x.slate} ui${x.reset}`;
    const be = `${dot(dash.backendUp ? 'good' : 'error')}${x.slate} api${x.reset}`;
    const where = (dash.frontendUp || dash.backendUp)
      ? `${x.dim}:${dash.port}${x.reset}`
      : `${x.coral}down :${dash.port}${x.reset}`;
    lines.push(`${x.purple}🖥  DASH${x.reset}  ${fe}  ${be}   ${DIV}   ${where}`);
  }

  return lines.join('\n');
}

// ── JSON output ──────────────────────────────────────────────────
function generateJSON() {
  const git = getGitInfo();
  return {
    user:       { name: git.name, gitBranch: git.gitBranch, modelName: getModelName() },
    domains:    getv1Progress(),
    security:   getSecurityStatus(),
    monoswarm:  getMonoswarmStatus(),
    system:     getSystemMetrics(),
    adrs:       getADRStatus(),
    hooks:      getHooksStatus(),
    lancedb:    getLanceDBStats(),
    tests:      getTestStats(),
    git:        { modified: git.modified, untracked: git.untracked, staged: git.staged, ahead: git.ahead, behind: git.behind },
    tokenCost:  getTokenCostSummary(),
    budget:     getBudgetStatus(),
    sessionCostUsd: host.costUsd,
    activeOrgs: getActiveOrgs(),
    lastUpdated: new Date().toISOString(),
  };
}

// ─── Mode state file ─────────────────────────────────────────────
const MODE_FILE = path.join(monomindDir(CWD), 'statusline-mode.txt');

function readMode() {
  try {
    if (fs.existsSync(MODE_FILE)) {
      return fs.readFileSync(MODE_FILE, 'utf-8').trim();
    }
  } catch { /* ignore */ }
  return 'full'; // default
}

// ─── Testability export (when required as a module, not run as CLI) ──────────
if (require.main !== module) {
  module.exports = {
    readJSON, safeStat, modelLabel, getVersion,
    getSecurityStatus, getMonoswarmStatus, getADRStatus,
    getHooksStatus, getActiveAgent, getLanceDBStats,
    getLearningStats, getTestStats, getIntegrationStatus,
    getActiveOrgs, getBudgetStatus,
    generateJSON, generateDashboard, generateStatusline,
  };
}

// ─── Main ───────────────────────────────────────────────────────
function main() {
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(generateJSON(), null, 2));
  } else if (process.argv.includes('--compact')) {
    console.log(JSON.stringify(generateJSON()));
  } else if (process.argv.includes('--single-line')) {
    console.log(generateStatusline());
  } else if (process.argv.includes('--toggle')) {
    // Toggle mode and print the new view
    const current = readMode();
    const next = current === 'compact' ? 'full' : 'compact';
    try {
      fs.mkdirSync(path.dirname(MODE_FILE), { recursive: true });
      fs.writeFileSync(MODE_FILE, next, 'utf-8');
    } catch { /* ignore */ }
    if (next === 'compact') {
      console.log(generateStatusline());
    } else {
      console.log(generateDashboard());
    }
  } else {
    // Default: respect mode state file
    const mode = readMode();
    if (mode === 'compact') {
      console.log(generateStatusline());
    } else {
      console.log(generateDashboard());
    }
  }
}

if (require.main === module) {
  readHostInput((input) => {
    host = input;
    main();
  });
}
