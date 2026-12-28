import os from 'node:os';
import path from 'node:path';

// How long each auxiliary surface last took (milliseconds), and what one is
// taken to need before it has ever run.
const _surfaceMs = new Map();
const UNMEASURED_SURFACE_MS = 50;
// How long past the deadline the documents are waited for: the search stops
// itself at the deadline, and this only catches one that cannot (#899).
const DOCUMENTS_GRACE_MS = 100;

/** Runs one search surface inside a request deadline (#899): an auxiliary
 *  surface that is not expected to finish in time is not started, a surface
 *  that overruns is left out, and both are named in `partial`. The documents
 *  are what the caller came for, so they are always searched: the search
 *  stops at the deadline with the best hits found so far and says so, which
 *  names them in `partial` too. Without a deadline a surface just runs. */
function underDeadline(deadlineAt, partial) {
  return async (surface, run) => {
    if (!deadlineAt) return run();
    const left = deadlineAt - Date.now();
    const leftOut = (waitMs, done) => {
      let timer;
      return Promise.race([
        done,
        new Promise((resolve) => {
          timer = setTimeout(
            () => {
              partial.add(surface);
              resolve(null);
            },
            Math.max(waitMs, 0),
          );
        }),
      ]).finally(() => clearTimeout(timer));
    };
    if (surface === 'documents') {
      const out = await leftOut(left + DOCUMENTS_GRACE_MS, run());
      if (out?.partial) partial.add(surface);
      return out;
    }
    const expected = _surfaceMs.get(surface) ?? UNMEASURED_SURFACE_MS;
    // A search blocks the process while it scans, so no timer can cut it off:
    // start one only with room to spare.
    if (left <= expected * 1.5) {
      // Age the estimate so one slow run does not exclude the surface for good.
      _surfaceMs.set(surface, expected * 0.8);
      partial.add(surface);
      return null;
    }
    const startedAt = Date.now();
    return leftOut(
      left,
      run().then((value) => {
        _surfaceMs.set(surface, Date.now() - startedAt);
        return value;
      }),
    );
  };
}

// Org dashboard routes: warm knowledge search.
// Registered, in order, by handleOrgRoutes in routes-org.mjs.
export async function handleOrgKnowledgeRoutes(req, res, url, corsOrigin, ctx) {
  // POST /api/knowledge/search — warm semantic knowledge search for hooks.
  // The dashboard server is the one long-lived process on the machine, so it
  // holds the local embedding model warm; per-prompt hook subprocesses (which
  // cannot afford a model load) POST here and fall back to keyword scoring
  // when this endpoint is cold/absent. Fully local — model + store on disk.
  if (req.method === 'POST' && url === '/api/knowledge/search') {
    let body = '';
    let overLimit = false;
    req.on('data', (c) => {
      if (overLimit) return;
      body += c;
      if (body.length > 64 * 1024) {
        // queries are prompts, not documents
        overLimit = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end('{"error":"request body too large"}');
        req.destroy();
      }
    });
    req.on('end', async () => {
      if (overLimit) return;
      const receivedAt = Date.now();
      try {
        const payload = JSON.parse(body || '{}');
        const query = String(payload.query || '').slice(0, 2000);
        const limit = Math.min(Math.max(parseInt(payload.limit, 10) || 3, 1), 10);
        const namespace =
          typeof payload.namespace === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(payload.namespace)
            ? payload.namespace
            : 'knowledge:shared';
        if (!query) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{"error":"query required"}');
          return;
        }
        // The prompt hook cannot wait for everything: past `deadlineMs` it gets
        // what was found, and `excerptChars` bounds each document passage.
        const deadlineMs = parseInt(payload.deadlineMs, 10);
        const deadlineAt =
          deadlineMs > 0 ? receivedAt + Math.min(Math.max(deadlineMs, 50), 10000) : 0;
        const excerptChars = parseInt(payload.excerptChars, 10);
        // The prompt hook's wait and injection floors assume no cross-encoder,
        // which also takes longer than a deadline allows: only a caller that
        // asks and sets no deadline (the dashboard's search box) is reranked.
        const skipRerank = payload.rerank !== true || deadlineAt > 0;
        const loaded = await ctx._getKnowledgeBridge();
        const bridge = loaded && {
          ...loaded,
          bridgeSearchEntries: (options) => loaded.bridgeSearchEntries({ ...options, skipRerank }),
        };
        if (!bridge) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end('{"error":"knowledge bridge unavailable"}');
          return;
        }
        // scope: project | global | all (default all) — project results get a
        // small tie boost; global hits are flagged so callers can show origin.
        const scope =
          payload.scope === 'project' || payload.scope === 'global' ? payload.scope : 'all';
        // Rule-based router (no LLM): chunks always run (this endpoint's
        // bread and butter); the auxiliary surfaces — distilled rules,
        // knowledge-graph triplets, pattern memories — only spend a query
        // when the router votes for them or routing is unconfident.
        let wantRules = true,
          wantKg = true,
          wantMemory = true,
          routedMemory = true;
        let rrfFuse = null;
        try {
          const routerMod = await import('../memory/query-router.js');
          const route = routerMod.routeQuery(query);
          rrfFuse = routerMod.rrfFuse;
          wantRules = !route.confident || route.surfaces.includes('rules');
          wantKg = !route.confident || route.surfaces.includes('kg');
          routedMemory = !route.confident || route.surfaces.includes('memory');
          wantMemory =
            routedMemory || (routerMod.surfacesFor?.(route)?.includes('memory') ?? false);
        } catch {
          /* router unavailable — keep all surfaces on */
        }
        // A caller putting results in a prompt asks the server to abstain (#900).
        const abstain = payload.abstain === true;
        let kgSearch = null;
        if (wantKg && scope !== 'global' && !abstain) {
          try {
            const graphSearch = (await import('../memory/memory-kg.js')).kgSearch;
            kgSearch = (options) => graphSearch({ ...options, skipRerank });
          } catch {
            /* kg unavailable */
          }
        }
        // Superseded-version filtering — the SAME rule `searchKnowledge` (and
        // therefore `monomind doc search` / `knowledge_search`) applies. This
        // endpoint queries the bridge directly for warmth, so without this it
        // would inject old document versions the Second Brain itself hides.
        let liveProj = new Set(),
          liveGlob = new Set(),
          isSuperseded = () => false;
        // metaProj/metaGlob distinguish "no metadata log" (cannot judge, keep
        // everything) from "log exists and is empty" (every document was
        // removed, keep nothing). Without them, `doc remove` of the last
        // document left its chunks being injected into every prompt.
        let metaProj = false,
          metaGlob = false;
        // What a captured web page or a note on one came from, else null.
        const capturedPages = new Map();
        const captureOf = (row) => {
          const key = String(row.key || '');
          const tag = (row.tags || []).find((t) => String(t).startsWith('url:'));
          const page = capturedPages.get(key.startsWith('doc:') ? key.split(':')[1] : '');
          if (!page && !tag && !key.startsWith('highlight:')) return null;
          return { ...page, url: page?.url ?? tag?.slice(4) };
        };
        try {
          const dp = await import('../knowledge/document-pipeline.js');
          // CLAUDE_PROJECT_DIR is whatever directory the user opened, which
          // can be a package subdirectory, while the CLI writes the metadata
          // log at the project root. Walk up to the nearest one that has it:
          // resolving the wrong root yields an empty live set, which silently
          // turns filtering OFF — and superseded rows are the large majority
          // of a long-lived store, so injection would be dominated by stale
          // document versions.
          const resolveKnowledgeRoot = (start) => {
            let probe = path.resolve(start);
            for (let up = 0; up < 8; up++) {
              if (dp.hasKnowledgeMetadata?.(probe)) return probe;
              const parent = path.dirname(probe);
              if (parent === probe) break;
              probe = parent;
            }
            return path.resolve(start);
          };
          const projRoot = resolveKnowledgeRoot(process.env.CLAUDE_PROJECT_DIR || process.cwd());
          const globRoot =
            process.env.MONOMIND_GLOBAL_BRAIN_DIR ||
            path.join(os.homedir(), '.monomind', 'global-brain');
          liveProj = dp.liveContentHashes(projRoot);
          liveGlob = dp.liveContentHashes(globRoot);
          metaProj = dp.hasKnowledgeMetadata?.(projRoot) ?? liveProj.size > 0;
          metaGlob = dp.hasKnowledgeMetadata?.(globRoot) ?? liveGlob.size > 0;
          for (const doc of [projRoot, globRoot].flatMap((root) => dp.listDocuments(root)))
            if (doc.canonicalUrl || doc.provenance)
              capturedPages.set(doc.contentHash, {
                url: doc.canonicalUrl ?? doc.provenance?.url,
                capturedAt: doc.provenance?.capturedAt,
              });
          isSuperseded = dp.isSupersededKey;
        } catch {
          /* pipeline unavailable — no filtering, same as before */
        }
        // A caller putting results straight into a prompt leaves captures out.
        const excludeCaptures = payload.excludeCaptures === true;
        // Fetch spare rows then, so captures do not take every document slot.
        const documentLimit = excludeCaptures ? limit * 10 : limit;
        const keepLive = (rows, live, hasMeta) =>
          (rows || [])
            .filter((r) => !isSuperseded(String(r.key || ''), live, hasMeta))
            .filter((r) => !excludeCaptures || !captureOf(r))
            .slice(0, limit);
        // Documents are what the caller came for; under a deadline the other
        // surfaces run after them, in the time that is left.
        const partial = new Set();
        const within = underDeadline(deadlineAt, partial);
        const search = (options) =>
          bridge.bridgeSearchEntries({ query, ...options }).catch(() => null);
        const documentSearches = [
          () =>
            scope !== 'global'
              ? within('documents', () =>
                  search({ namespace, limit: documentLimit, deadlineAt: deadlineAt || undefined }),
                )
              : null,
          () =>
            scope !== 'project'
              ? within('documents', () =>
                  search({
                    namespace: 'knowledge:global',
                    limit: documentLimit,
                    dbPath: '@global',
                    deadlineAt: deadlineAt || undefined,
                  }),
                )
              : null,
        ];
        const auxiliarySearches = [
          // Distilled rules ("when X do Y") learned from sessions/runs —
          // small namespace, high injection value, threshold keeps it quiet.
          () =>
            scope !== 'global' && wantRules
              ? within('rules', () => search({ namespace: 'rules', limit: 2, threshold: 0.45 }))
              : null,
          // Knowledge-graph triplets: relationship-shaped queries surface
          // facts no chunk contains. Triplet scores derive from seeded
          // cosine matches (≥0.35), so they clear callers' relevance floors.
          () =>
            scope !== 'global' && kgSearch
              ? within('kg', () => kgSearch({ query, limit: 4 }).catch(() => null))
              : null,
          // Past patterns/decisions and plain notes saved in the default namespace.
          () =>
            scope !== 'global' && wantMemory
              ? within('memory', async () => {
                  const [patterns, defaults] = await Promise.all([
                    search({ namespace: 'patterns', limit: 2, threshold: 0.4 }),
                    search({ namespace: 'default', limit: 2, threshold: 0.4 }),
                  ]);
                  const patternResults = patterns?.results || [];
                  const defaultResults = defaults?.results || [];
                  const seen = new Set();
                  const results = [...patternResults, ...defaultResults]
                    .filter((r) => {
                      if (seen.has(r.id)) return false;
                      seen.add(r.id);
                      return true;
                    })
                    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
                    .slice(0, 2);
                  return {
                    ...(patterns || defaults || {}),
                    searchMethod:
                      patterns?.searchMethod === 'semantic' || defaults?.searchMethod === 'semantic'
                        ? 'semantic'
                        : (patterns?.searchMethod ?? defaults?.searchMethod),
                    fallbackReason: patterns?.fallbackReason ?? defaults?.fallbackReason,
                    results,
                    patternResults,
                    defaultResults,
                  };
                })
              : null,
        ];
        const together = (searches) => Promise.all(searches.map((run) => run()));
        const oneByOne = async (searches) => {
          const out = [];
          for (const run of searches) out.push(await run());
          return out;
        };
        const [[projRaw, globRaw], [rules, graph, mems]] = deadlineAt
          ? [await together(documentSearches), await oneByOne(auxiliarySearches)]
          : await Promise.all([together(documentSearches), together(auxiliarySearches)]);
        // The evidence each bridge hit was found by, and whether it clears the
        // floor for being put in a prompt (#900). A caller that does so sends
        // `abstain`: it is served only hits that clear, and no knowledge-graph
        // triplets, whose scores are on no calibrated scale.
        let judge = null;
        try {
          const fusion = await import('../memory/memory-bridge-fusion.js');
          const floor = Number(payload.relevanceFloor);
          const floors = Number.isFinite(floor)
            ? { semantic: floor, keyword: floor }
            : fusion.injectionFloorsFor();
          // Opt-in: one floor on the fused score in place of the two above
          // (`true` is the calibrated one for the active embedding tier).
          const fused =
            payload.fusedFloor === true
              ? fusion.fusedInjectionFloorFor()
              : typeof payload.fusedFloor === 'number' && payload.fusedFloor > 0
                ? payload.fusedFloor
                : undefined;
          judge = (r) => fusion.injectionEvidence(r, floors, fused);
        } catch {
          /* fusion module unavailable — no evidence, and nothing clears */
        }
        const judged = (r) => (judge && typeof r.coverage === 'number' ? judge(r) : null);
        const evidence = (r) => {
          const e = judged(r);
          return e
            ? {
                method: r.method,
                ...(typeof r.cosine === 'number' ? { cosine: r.cosine } : {}),
                coverage: r.coverage,
                relevance: e.relevance,
                relevanceBy: e.relevanceBy,
              }
            : {};
        };
        const clearing = (rows) => (abstain ? (rows || []).filter((r) => judged(r)?.clears) : rows);
        const primaryLists = [
          keepLive(clearing(projRaw?.results), liveProj, metaProj).map((r) => ({
            id: r.id,
            key: r.key,
            content: String(r.content || '').slice(0, 2000),
            score: r.score + 0.05,
            global: false,
            tags: r.tags,
            importance: 0.6,
            ...evidence(r),
          })),
          keepLive(clearing(globRaw?.results), liveGlob, metaGlob).map((r) => ({
            id: r.id,
            key: r.key,
            content: String(r.content || '').slice(0, 2000),
            score: r.score,
            global: true,
            tags: r.tags,
            ...evidence(r),
          })),
          (clearing(rules?.results) || []).map((r) => ({
            id: r.id,
            key: r.key,
            content: String(r.content || '').slice(0, 2000),
            score: r.score + 0.05,
            global: false,
            rule: true,
            tags: r.tags,
            importance: 0.7,
            ...evidence(r),
          })),
          (graph?.triplets || []).map((t, i) => ({
            id: `kg:${i}:${t.source}|${t.relation}|${t.target}`,
            key: `kg:${t.source}`,
            content: String(
              t.source +
                ' —' +
                t.relation +
                '→ ' +
                t.target +
                (t.fact && t.fact !== `${t.source} ${t.relation} ${t.target}`
                  ? ` (${String(t.fact).slice(0, 300)})`
                  : ''),
            ).slice(0, 2000),
            score: t.score,
            global: false,
            triplet: true,
          })),
        ];
        const mapMemory = (rows) =>
          (clearing(rows) || []).map((r) => ({
            id: r.id,
            key: r.key,
            content: String(r.content || '').slice(0, 2000),
            score: r.score,
            global: false,
            memory: true,
            tags: r.tags,
            ...evidence(r),
          }));
        const patternMemoryList = mapMemory(mems?.patternResults);
        const fallbackMemoryList = mapMemory(routedMemory ? mems?.defaultResults : mems?.results);
        const fuseLists = (items) =>
          rrfFuse
            ? rrfFuse(items, limit)
            : items
                .flat()
                .sort((a, b) => b.score - a.score)
                .slice(0, limit);
        // Rank-fuse across surfaces (raw scores aren't comparable between
        // cosine chunks and blended triplets); each item keeps its native
        // score so downstream relevance floors still apply. For history
        // queries, patterns fuse with documents as before while default notes
        // fill only spare slots; for plain queries, all notes fill spare slots.
        const mainLists = routedMemory ? [...primaryLists, patternMemoryList] : primaryLists;
        const primary = fuseLists(mainLists);
        const fused =
          primary.length >= limit || !fallbackMemoryList.length
            ? primary
            : (() => {
                const seen = new Set(primary.map((r) => r.id));
                const extras = fuseLists([fallbackMemoryList])
                  .filter((r) => !seen.has(r.id))
                  .slice(0, limit - primary.length);
                return [...primary, ...extras];
              })();
        const merged = fused.map(({ importance, rrf, ...r }) => r);
        // Document hits are served as the passage that matches the query, cut
        // from the whole chunk, not as the chunk's head (#899).
        try {
          const { excerptForHit, SEARCH_EXCERPT_CHARS } = await import('../knowledge/excerpt.js');
          await Promise.all(
            merged
              .filter((m) => !m.rule && !m.triplet && !m.memory)
              .map(async (m) => {
                const excerpt = await excerptForHit(bridge, query, m, {
                  namespace: m.global ? 'knowledge:global' : namespace,
                  ...(m.global ? { dbPath: '@global' } : {}),
                  ...(excerptChars > 0
                    ? { maxChars: Math.min(Math.max(excerptChars, 80), 2000), singleLine: true }
                    : { maxChars: SEARCH_EXCERPT_CHARS, sectionCounts: true }),
                });
                m.content = excerpt.text;
                m.tags = excerpt.tags;
                const capture = captureOf(m);
                if (capture) m.capture = capture;
              }),
          );
        } catch {
          /* excerpt module unavailable — serve the head of each chunk */
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {}),
        });
        // How the DOCUMENT stores were searched speaks for the answer; the
        // auxiliary surfaces only when no document store reported.
        const documents = [projRaw, globRaw].some((r) => r?.searchMethod);
        const { combineSearchMethods } = await import('../knowledge/search-method.js');
        const ran = combineSearchMethods(documents ? [projRaw, globRaw] : [rules, mems]);
        // Counted for `memory stats` (#909); the hits were counted above.
        const counted = { surface: 'api_knowledge_search', method: ran.searchMethod || 'unknown' };
        bridge.bridgeRecordSearch?.({ ...counted, zeroHit: !merged.length }).catch(() => {});
        res.end(
          JSON.stringify({
            method: ran.searchMethod || (merged.length ? 'mixed' : 'none'),
            ...(ran.fallbackReason ? { fallbackReason: ran.fallbackReason } : {}),
            ...(partial.size ? { partial: [...partial] } : {}),
            results: merged,
          }),
        );
        // Served excerpts are (very likely) injected into the caller's prompt —
        // that IS usage. Reinforce frequency_weight, per-store, fire-and-forget,
        // once the answer is out: the write is slow on a large store (#899).
        setImmediate(() => {
          try {
            const projIds = merged.filter((m) => !m.global && !m.triplet && m.id).map((m) => m.id);
            const globIds = merged.filter((m) => m.global && m.id).map((m) => m.id);
            if (projIds.length) bridge.bridgeRecordUsage?.({ entryIds: projIds }).catch(() => {});
            if (globIds.length)
              bridge.bridgeRecordUsage?.({ entryIds: globIds, dbPath: '@global' }).catch(() => {});
          } catch {
            /* best effort */
          }
        });
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return true;
  }
  return false;
}
