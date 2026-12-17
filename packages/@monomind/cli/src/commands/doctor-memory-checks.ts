/**
 * Doctor — memory checks: project root resolution, memory database, knowledge
 * graph, Second Brain model and document extractors, memory proficiency.
 * Extracted from doctor-project-checks.ts.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inspectStore, recoverySteps } from '../memory/memory-store-health.js';
import {
  embeddingModelLoadError,
  MEMORY_EMBEDDING_MODEL,
  missingEmbeddingFiles,
} from '../utils/embedding-models.js';
import { MEMORY_DB_CANDIDATE_PATHS } from '../utils/paths.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { describeStaleRuntime, type StaleOptions, staleRuntime } from '../utils/stale-runtimes.js';
import { loadTransformers, transformersCacheDir } from '../utils/transformers-loader.js';
import type { HealthCheck } from './doctor-env-checks.js';

/** o-16 (AC-6): the marker walk that resolves "this project" for the Memory
 *  & Knowledge store can silently adopt a wrong ancestor — the incident that
 *  motivated this check was a shared scratch parent's bare `.monomind`
 *  capturing an unrelated fixture, with no visible symptom until a search
 *  came back empty. Disclose the resolved root and why it was chosen, so a
 *  user can see which directory their brain is keyed to without reading code
 *  or debug logs. Always 'info': the resolution itself is never a health
 *  problem, only the failure to see it was.
 *
 *  Named/scoped to "Memory Project Root", not a bare "Project Root" (o-16
 *  revision 1, reviewer MAJOR 2): `MONOMIND_PROJECT_ROOT` has a SECOND,
 *  independent consumer — `mcp-tools/guidance-tools.ts:findProjectRoot()`,
 *  which uses a different marker (`.claude`) and can legitimately resolve a
 *  different directory (see the divergence explained at
 *  `memory-bridge.ts`'s `getProjectRoot()` doc comment). A generic "Project
 *  Root" label would claim there is one true answer when this commit is
 *  what creates a state where two resolvers can disagree — this check must
 *  not be the thing that misleads about that. */
export async function checkProjectRoot(): Promise<HealthCheck> {
  const name = 'Memory Project Root';
  const { getProjectRootResolution } = await import('../memory/memory-bridge.js');
  const { root, reason, ignoredBareMonomind, invalidAnchor } = getProjectRootResolution();
  const reasonText: Record<typeof reason, string> = {
    'explicit-anchor': 'MONOMIND_PROJECT_ROOT anchor',
    git: 'nearest .git ancestor',
    'monomind-at-start': 'starting directory carries .monomind',
    'monomind-with-marker': '.monomind ancestor confirmed by a project manifest',
    'start-fallback': 'no adoptable marker found — using the current directory',
  };
  // o-16 revision 1 (dev-lead Addition 1): the anchor's own disclosure must
  // cover the ambiguous case it exists to resolve — a SET-but-INVALID
  // anchor — not just the happy path, or a typo'd MONOMIND_PROJECT_ROOT
  // silently does nothing and the user has no way to find out why. Appended
  // regardless of which `reason` the walk ultimately fell back to.
  const invalidAnchorNote = invalidAnchor
    ? ` [MONOMIND_PROJECT_ROOT="${invalidAnchor.value}" ignored — ${invalidAnchor.problem}]`
    : '';
  if (reason === 'start-fallback' && ignoredBareMonomind) {
    return {
      name,
      status: 'info',
      message: `${root} (${reasonText[reason]}; ignored bare .monomind at ${ignoredBareMonomind} — add a project marker there, or set MONOMIND_PROJECT_ROOT, to adopt it)${invalidAnchorNote}`,
    };
  }
  return { name, status: 'info', message: `${root} (${reasonText[reason]})${invalidAnchorNote}` };
}

/** The stores memory and knowledge commands really open: this project's and
 *  the global brain. Null when neither exists yet. */
async function checkMemoryStores(): Promise<HealthCheck | null> {
  const name = 'Memory Database';
  const { bridgeGetDbPath, GLOBAL_BRAIN } = await import('../memory/memory-bridge.js');
  const stores = [
    { label: 'project', file: join(bridgeGetDbPath(), 'memory.db') },
    { label: 'global brain', file: join(bridgeGetDbPath(GLOBAL_BRAIN), 'memory.db') },
  ]
    .map((store) => ({ ...store, health: inspectStore(store.file) }))
    .filter((store) => store.health.state !== 'absent');
  if (!stores.length) return null;

  const describe = ({ label, file, health }: (typeof stores)[number]): string => {
    if (health.state !== 'ok') return `${label} store ${file} is ${health.state}: ${health.reason}`;
    const sizeMB = ((health.bytes ?? 0) / 1024 / 1024).toFixed(2);
    return `${label} ${file} (${sizeMB} MB, ${health.entries} entries)`;
  };
  const message = stores.map(describe).join(' · ');
  const damaged = stores.filter((store) => store.health.state === 'damaged');
  if (damaged.length) {
    return {
      name,
      status: 'fail',
      message,
      fix: damaged.map((store) => recoverySteps(store.file)).join('; '),
    };
  }
  const unchecked = stores.some((store) => store.health.state === 'unchecked');
  return { name, status: unchecked ? 'warn' : 'pass', message };
}

export async function checkMemoryDatabase(): Promise<HealthCheck> {
  const stores = await checkMemoryStores();
  if (stores) return stores;
  const dbPaths = MEMORY_DB_CANDIDATE_PATHS;
  for (const dbPath of dbPaths) {
    if (existsSync(dbPath)) {
      try {
        const sizeMB = (statSync(dbPath).size / 1024 / 1024).toFixed(2);
        return { name: 'Memory Database', status: 'pass', message: `${dbPath} (${sizeMB} MB)` };
      } catch {
        return { name: 'Memory Database', status: 'warn', message: `${dbPath} (unable to stat)` };
      }
    }
  }
  return {
    name: 'Memory Database',
    status: 'warn',
    message: 'Not initialized',
    fix: 'monomind memory init',
  };
}

function age(at: number | null): string {
  if (at === null) return 'never';
  const hours = Math.floor((Date.now() - at) / 3_600_000);
  if (hours < 1) return 'under 1h ago';
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

/** The Stop hook asks for a session's durable facts only when this is exactly
 * `true` (kg-distill-handler.cjs), so on a default install an interactive
 * session never fills the graph. Said only while the project graph is empty. */
const NUDGE_OFF = 'the once-per-session distil request is off (MONOMIND_KG_NUDGE is not "true")';
const NUDGE_FIX = 'set MONOMIND_KG_NUDGE=true to have the Stop hook ask once per session';
const nudgeIsOff = (): boolean => process.env.MONOMIND_KG_NUDGE !== 'true';

/** Memory knowledge graph (cognee port): entities/relations/rules distilled
 * from sessions and org runs. Informational — an empty graph on a fresh
 * project is normal, so it never fails; leftover post-task entries warn. */
export async function checkMemoryKnowledgeGraph(): Promise<HealthCheck> {
  const name = 'Memory Knowledge Graph';
  try {
    const kg = await import('../memory/memory-kg.js');
    const bridge = await import('../memory/memory-bridge.js');
    const project = await kg.kgStats();
    const { kgHealth } = await import('../memory/memory-kg-health.js');
    const health = await kgHealth();
    // Session notes live outside the graph (#903); only look when one exists.
    const distill = await import('../memory/memory-kg-distill.js');
    let notes: string | null = null;
    if (existsSync(distill.unverifiedKgPath())) {
      const dbPath = distill.openUnverifiedKgStore();
      const s = await kg.kgStats({ dbPath });
      if (s.nodes)
        notes = `session notes (unverified) ${s.nodes}n/${s.edges}e, last ${age((await kgHealth(dbPath)).lastIngestAt)}`;
    }
    // Org KG facts are namespaced per org (kg:nodes:org:<name> etc.), so an
    // unscoped kgStats against the org store reads the now-unused flat
    // namespaces and reports zero for every org. Read each org's own scope
    // instead — the org store holds all of them, keyed by scope. Each org is
    // reported on its own (#904): a sum hid an empty project graph.
    // The project root, as memory_kg_search's `org` read resolves it.
    const root = bridge.getProjectRoot();
    const orgDb = join(monomindDir(root), 'org-memory');
    type Counts = { nodes: number; edges: number; rules: number };
    let orgs: { name: string; stats: Counts }[] | null = null;
    if (existsSync(orgDb)) {
      const { orgKgScope } = await import('../orgrt/org-memory.js');
      const { listOrgConfigFiles } = await import('./org.js');
      const orgsDir = join(monomindDir(root), 'orgs');
      const orgNames = existsSync(orgsDir)
        ? listOrgConfigFiles(orgsDir).map((f) => f.replace(/\.json$/, ''))
        : [];
      orgs = [];
      for (const name of orgNames)
        orgs.push({ name, stats: await kg.kgStats({ dbPath: orgDb, scope: orgKgScope(name) }) });
    }
    await bridge.shutdownBridge().catch(() => {
      /* best effort */
    });
    const filled = (s: Counts): boolean => s.nodes + s.rules > 0;
    const orgsFilled = (orgs ?? []).filter((o) => filled(o.stats));
    const empty = project.nodes === 0 && !orgsFilled.length;
    const fmt = (s: Counts): string => `${s.nodes}n/${s.edges}e/${s.rules}r`;
    if (empty && !notes) {
      return {
        name,
        status: 'warn',
        message: `Empty — sessions/org runs have not distilled knowledge yet${nudgeIsOff() ? `; ${NUDGE_OFF}` : ''}`,
        fix: `org runs call org_learn automatically; sessions use memory_kg_ingest${nudgeIsOff() ? `; ${NUDGE_FIX}` : ''}`,
      };
    }
    const heuristic = health.nodes
      ? `, ${Math.round((health.heuristicNodes / health.nodes) * 100)}% heuristic nodes`
      : '';
    const message = [
      `project ${fmt(project)}, last ingest ${age(health.lastIngestAt)}${heuristic}`,
      ...(orgs && !orgsFilled.length ? ['org 0n/0e/0r'] : []),
      ...orgsFilled.map((o) => `org ${o.name} ${fmt(o.stats)}`),
      notes,
    ]
      .filter(Boolean)
      .join(' · ');
    if (health.postTaskEntries) {
      return {
        name,
        status: 'warn',
        message: `${health.postTaskEntries} contentless post-task entries · ${message}`,
        fix: 'monomind doctor -c kg --fix   (removes only what hooks-post-task wrote)',
      };
    }
    if (!filled(project) && orgsFilled.length) {
      const org = orgsFilled[0].name;
      return {
        name,
        status: 'warn',
        message: `Project graph is empty; sessions do not read org graphs by default${nudgeIsOff() ? `; ${NUDGE_OFF}` : ''} · ${message}`,
        fix: `memory_kg_search with org: "${org}" reads one; monomind org memory ${org} promote <run-ref> shares a run${nudgeIsOff() ? `; ${NUDGE_FIX}` : ''}`,
      };
    }
    return { name, status: 'pass', message };
  } catch (err) {
    return {
      name,
      status: 'warn',
      message: `Check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** `doctor --fix`: remove the post-task entries (#903). Null: there are none. */
export async function fixPostTaskGraphEntries(): Promise<boolean | null> {
  const { kgHealth, kgRemovePostTaskEntries } = await import('../memory/memory-kg-health.js');
  try {
    if (!(await kgHealth()).postTaskOrigins.length) return null;
    return (await kgRemovePostTaskEntries()).success;
  } finally {
    const bridge = await import('../memory/memory-bridge.js');
    await bridge.shutdownBridge().catch(() => {
      /* best effort */
    });
  }
}

/** The knowledge bases `doctor` looks at: this project's and the global brain. */
async function knowledgeBases(): Promise<{ scope: string; label: string; root: string }[]> {
  const { getProjectRoot } = await import('../memory/memory-bridge.js');
  const { getKnowledgeRoot } = await import('../knowledge/document-store.js');
  return [
    { scope: 'shared', label: 'project', root: getProjectRoot() },
    { scope: 'global', label: 'global', root: getKnowledgeRoot('global') },
  ];
}

/** Knowledge corpus hygiene (#901): documents indexed from generated agent
 * trees (`.claude`, `.gemini`, ...) before directory ingest stopped taking dot
 * directories. Old stores keep them until `doc gc --apply` runs once; nothing
 * ran it on upgrade, so search only hid the duplicates. */
export async function checkKnowledgeCorpus(): Promise<HealthCheck> {
  const name = 'Knowledge Corpus';
  try {
    const { countLeftoverDotRecords } = await import('../knowledge/document-gc.js');
    const found = (await knowledgeBases())
      .map((b) => ({ ...b, count: countLeftoverDotRecords(b.root) }))
      .filter((b) => b.count > 0);
    if (!found.length) {
      return { name, status: 'pass', message: 'No documents indexed from generated trees' };
    }
    const total = found.reduce((sum, b) => sum + b.count, 0);
    return {
      name,
      status: 'warn',
      message: `${total} indexed document${total === 1 ? '' : 's'} in generated trees (${found.map((b) => `${b.label} ${b.count}`).join(', ')}) — search hides the duplicates but they stay in the store`,
      fix: 'monomind doctor -c knowledge --fix   (the same as `monomind doc gc --apply`, plus `--global` for the global brain; run it twice: the second pass reclaims the rows)',
    };
  } catch (err) {
    return {
      name,
      status: 'warn',
      message: `Check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** `doctor --fix`: forget generated-tree records and reclaim their rows (two
 * gc passes, the second takes what the first made unreferenced). Null: none. */
export async function fixKnowledgeCorpus(): Promise<boolean | null> {
  const { collectGarbage, countLeftoverDotRecords } = await import('../knowledge/document-gc.js');
  const todo = (await knowledgeBases()).filter((b) => countLeftoverDotRecords(b.root) > 0);
  if (!todo.length) return null;
  try {
    for (const { scope, root } of todo) {
      await collectGarbage({ scope, rootDir: root, apply: true });
      await collectGarbage({ scope, rootDir: root, apply: true });
    }
    return true;
  } finally {
    const bridge = await import('../memory/memory-bridge.js');
    await bridge.shutdownBridge().catch(() => {
      /* best effort */
    });
  }
}

/** Count live (non-tombstoned) ingested documents under a brain root, without
 * creating the directory — `listDocuments` mkdir's its metadata dir, which
 * would materialize an empty global brain just by running doctor. */
async function countBrainDocs(root: string): Promise<number> {
  if (!existsSync(join(monomindDir(root), 'knowledge', 'doc-metadata.jsonl'))) return 0;
  try {
    const { listDocuments } = await import('../knowledge/document-pipeline.js');
    return listDocuments(root).length;
  } catch {
    return 0;
  }
}

/** Second Brain: when there is any indexed knowledge — ingested docs in this
 * project, the personal global brain, or the monograph god-node chunk —
 * semantic search needs the local embedding model. Its absence is silent
 * (search degrades to keyword matching), so surface it here instead. */
export async function checkSecondBrainModel(ensure: StaleOptions = {}): Promise<HealthCheck> {
  const name = 'Second Brain Model';
  const { getGlobalBrainDir, getProjectRoot, localEmbeddingsDisabled } = await import(
    '../memory/memory-bridge.js'
  );
  // An upgrade that moved the runtime pin: said whatever is indexed, since
  // memory entries are embedded too.
  const stale = localEmbeddingsDisabled()
    ? undefined
    : staleRuntime('@huggingface/transformers', ensure);
  if (stale) {
    return {
      name,
      status: 'warn',
      message: `${describeStaleRuntime(stale)} — semantic search is off (keyword matching only)`,
      fix: 'monomind download-embeddings  (once, while online; about 500 MB)',
      fixSafety: 'confirm',
      keepOnFreshInstall: true,
    };
  }
  const projectDocs = await countBrainDocs(getProjectRoot());
  const globalDocs = await countBrainDocs(getGlobalBrainDir());
  // chunks.jsonl holds the monograph god-node chunk — knowledge with no doc
  // ingest. Unlike the document store it is written per-CWD by the session
  // hook, not at the project root, so check both rather than assuming.
  const chunksIn = (root: string): boolean =>
    existsSync(join(monomindDir(root), 'knowledge', 'chunks.jsonl'));
  const hasChunks = chunksIn(getProjectRoot()) || chunksIn(process.cwd());
  if (!projectDocs && !globalDocs && !hasChunks) {
    return { name, status: 'pass', message: 'No knowledge indexed (nothing to check)' };
  }
  const indexed = [
    projectDocs ? `${projectDocs} project doc${projectDocs === 1 ? '' : 's'}` : null,
    globalDocs ? `${globalDocs} global doc${globalDocs === 1 ? '' : 's'}` : null,
    !projectDocs && !globalDocs ? 'monograph god-nodes' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  if (localEmbeddingsDisabled()) {
    return {
      name,
      status: 'warn',
      message: `Local embeddings are switched off (MONOMIND_NO_LOCAL_EMBEDDINGS=1) — searches use keyword matching (${indexed})`,
      fix: 'unset MONOMIND_NO_LOCAL_EMBEDDINGS',
    };
  }
  const cacheRoot = transformersCacheDir();
  if (!cacheRoot) {
    return {
      name,
      status: 'warn',
      message:
        'Embedding runtime not installed — semantic search degraded to keyword matching until first use',
      fix: 'run `monomind download-embeddings` once while online (installs @huggingface/transformers into ~/.monomind/deps and fetches the models)',
    };
  }
  // The weights the bridge opens, not just the model's directory: an
  // interrupted download leaves a directory holding only config.json (#894).
  const missing = missingEmbeddingFiles(MEMORY_EMBEDDING_MODEL, cacheRoot);
  if (!missing.length) {
    // Files that are there can still be cut off: only loading them tells.
    const broken = await loadTransformers({ install: false })
      .then((hf) => embeddingModelLoadError(hf, MEMORY_EMBEDDING_MODEL))
      .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    if (broken) {
      return {
        name,
        status: 'warn',
        keepOnFreshInstall: true,
        message: `Embedding model is on disk but cannot be loaded (${broken}) — searches use keyword matching`,
        fix: 'run `monomind download-embeddings` once while online: it fetches a model that does not load again',
      };
    }
    return {
      name,
      status: 'pass',
      message: `Local embedding model cached — semantic search active (${indexed})`,
    };
  }
  return {
    name,
    status: 'warn',
    message: `Embedding model not downloaded (missing ${missing.join(', ')}) — searches use keyword matching until it is`,
    // Query-time paths all pass local_files_only and never fetch.
    fix: 'run `monomind download-embeddings` once while online (~240 MB, plus the ~132 MB search reranker, one time)',
  };
}

/**
 * AutoMem proficiency check — reports memory learning health
 */
export async function checkMemoryProficiency(): Promise<HealthCheck> {
  try {
    const intelligenceMod = await import('../memory/intelligence.js');
    const stats = intelligenceMod.getMemoryProficiencyStats();
    const bankStats = intelligenceMod.getIntelligenceStats();

    if (stats.totalDecisions === 0) {
      return {
        name: 'Memory Proficiency',
        status: 'pass',
        message: 'AutoMem active — no decisions recorded yet (builds up over sessions)',
      };
    }

    const successPct = Math.round(stats.successRate * 100);
    const hitPct = Math.round(stats.patternHitRate * 100);
    const msg = `${stats.totalDecisions} decisions, ${successPct}% success, ${stats.proficiencyPatterns} patterns, ${hitPct}% hit rate (bank: ${bankStats.patternsLearned} total)`;

    if (stats.successRate < 0.5) {
      return { name: 'Memory Proficiency', status: 'warn', message: msg };
    }
    return { name: 'Memory Proficiency', status: 'pass', message: msg };
  } catch {
    return {
      name: 'Memory Proficiency',
      status: 'warn',
      message: 'Could not load intelligence module',
    };
  }
}

/** Second Brain document ingestion: whether the "documents" capability is
 * active for this project. Read directly from capabilities.json rather than
 * re-running the directory scan — doctor should report on what's actually
 * activated, not re-detect. */
function isDocumentsCapabilityActive(cwd: string): boolean {
  try {
    const capsPath = join(monomindDir(cwd), 'capabilities.json');
    if (!existsSync(capsPath)) return false;
    const parsed = JSON.parse(readFileSync(capsPath, 'utf8')) as { active?: string[] };
    return Array.isArray(parsed.active) && parsed.active.includes('documents');
  } catch {
    return false;
  }
}

/** Per-extractor health for Second Brain document ingestion (MEM-8/MEM-9):
 * one check per format family (PDF, DOCX, XLSX/XLS/ODS, PPTX/ODT/ODP/EPUB,
 * legacy DOC/PPT/Pages) instead of a single blanket "documents" check, so
 * `doctor` can report exactly which formats are functional vs broken.
 * No-op (empty array) when the documents capability isn't active — nothing
 * to report if this project doesn't ingest documents. */
export async function checkDocumentExtractors(): Promise<HealthCheck[]> {
  if (!isDocumentsCapabilityActive(process.cwd())) return [];
  try {
    const { documentsCapability } = await import('../capabilities/cap-documents.js');
    const checks = (await documentsCapability.healthChecks?.()) ?? [];
    return checks.map((c) => ({
      name: c.name,
      status: c.status,
      message: c.message,
      fix: c.hint ?? c.fix,
    }));
  } catch (err) {
    return [
      {
        name: 'Document Extractors',
        status: 'warn',
        message: `Check failed: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }
}
