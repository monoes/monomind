import path from 'node:path';
import { monomindDir } from '../utils/setup-dir.mjs';
import fs from './project-fs.mjs';

// The graph database is data read from a project: opened read-only, with the
// functions its own views and triggers may call limited to harmless ones.
const sqliteArgs = (dbPath) => ['-readonly', '-json', dbPath];
const sqliteInput = (sql) => `PRAGMA trusted_schema=OFF;\n${sql};`;

const GRAPH_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

const safeJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c');

// Monograph dashboard routes (extracted from routes-monograph.mjs).
// Registered, in order, by handleMonographRoutes in routes-monograph.mjs.
export async function handleMonographHtmlRoutes(req, res, url, corsOrigin, ctx) {
  // ------------------------------------------------------- GET /api/monograph-html
  if (req.method === 'GET' && url === '/api/monograph-html') {
    try {
      const qs = new URL(req.url, 'http://localhost').searchParams;
      const dir = qs.get('dir') || ctx.projectDir || process.cwd();
      const d = path.resolve(dir || process.cwd());
      const dbPath = path.join(monomindDir(d), 'monograph.db');

      // Generate HTML on-the-fly from SQLite DB
      if (fs.existsSync(dbPath)) {
        let html;
        try {
          // Try better-sqlite3 first (fast, in-process)
          const { openDb, closeDb } = await import(
            new URL('../../../../monograph/dist/src/storage/db.js', import.meta.url).href
          );
          const { toHtml } = await import(
            new URL('../../../../monograph/dist/src/export/html.js', import.meta.url).href
          );
          const db = openDb(dbPath);
          try {
            const rawNodes = db.prepare('SELECT * FROM nodes LIMIT 5000').all();
            const rawEdges = db.prepare('SELECT * FROM edges').all();
            const parsedNodes = rawNodes.map((n) => ({
              id: n.id,
              label: n.label,
              name: n.name,
              normLabel: n.norm_label,
              filePath: n.file_path,
              startLine: n.start_line,
              endLine: n.end_line,
              communityId: n.community_id,
              isExported: !!n.is_exported,
              language: n.language,
              properties: n.properties ? JSON.parse(n.properties) : {},
            }));
            const parsedEdges = rawEdges.map((e) => ({
              id: e.id,
              sourceId: e.source_id,
              targetId: e.target_id,
              relation: e.relation,
              confidence: e.confidence,
              confidenceScore: e.confidence_score,
              weight: e.weight,
            }));
            html = toHtml(parsedNodes, parsedEdges);
          } finally {
            closeDb(db);
          }
        } catch {
          // Fallback: sqlite3 CLI + inline Sigma.js graph
          const { execFileSync } = await import('node:child_process');
          const runSql = (sql) => {
            try {
              return JSON.parse(
                execFileSync('sqlite3', sqliteArgs(dbPath), {
                  cwd: path.dirname(process.execPath), // outside every project
                  encoding: 'utf-8',
                  timeout: 15000,
                  maxBuffer: 50 * 1024 * 1024,
                  input: sqliteInput(sql),
                }) || '[]',
              );
            } catch {
              return [];
            }
          };
          const rawNodes = runSql(
            'SELECT id, name, label, file_path, community_id FROM nodes LIMIT 2000',
          );
          const rawEdges = runSql('SELECT source_id, target_id, relation FROM edges');
          const degree = new Map();
          for (const n of rawNodes) degree.set(n.id, 0);
          for (const e of rawEdges) {
            if (degree.has(e.source_id))
              degree.set(e.source_id, (degree.get(e.source_id) || 0) + 1);
            if (degree.has(e.target_id))
              degree.set(e.target_id, (degree.get(e.target_id) || 0) + 1);
          }
          const topNodes = [...rawNodes]
            .sort((a, b) => (degree.get(b.id) || 0) - (degree.get(a.id) || 0))
            .slice(0, 500);
          const topIds = new Set(topNodes.map((n) => n.id));
          const filteredEdges = rawEdges
            .filter((e) => topIds.has(e.source_id) && topIds.has(e.target_id))
            .slice(0, 2000);
          const colors = [
            '#4E79A7',
            '#F28E2B',
            '#E15759',
            '#76B7B2',
            '#59A14F',
            '#EDC948',
            '#B07AA1',
            '#FF9DA7',
            '#9C755F',
            '#BAB0AC',
          ];
          const nodesJson = safeJson(
            topNodes.map((n, i) => {
              const d = degree.get(n.id) || 1;
              const c =
                n.community_id != null
                  ? colors[n.community_id % colors.length]
                  : colors[i % colors.length];
              return {
                id: n.id,
                label: n.name || n.id,
                x: Math.cos(i * 0.618 * Math.PI * 2) * 300 + Math.random() * 50,
                y: Math.sin(i * 0.618 * Math.PI * 2) * 300 + Math.random() * 50,
                size: Math.min(3 + Math.sqrt(d) * 2, 20),
                color: c,
              };
            }),
          );
          const edgesJson = safeJson(
            filteredEdges.map((e, i) => ({
              id: `e${i}`,
              source: e.source_id,
              target: e.target_id,
            })),
          );
          html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Monograph</title>
<style>*{margin:0;padding:0;box-sizing:border-box}body{background:#0f0f1a;overflow:hidden;font-family:ui-monospace,Menlo,Consolas,monospace;color:#ccc}#g{width:100vw;height:100vh;display:block}#tip{position:fixed;display:none;pointer-events:none;background:rgba(15,15,26,0.94);border:1px solid rgba(255,255,255,0.14);padding:4px 8px;border-radius:3px;font-size:11px;color:#e2e8f0}</style></head>
<body><canvas id="g"></canvas><div id="tip"></div><script>
const NODES=${nodesJson};
const EDGES=${edgesJson};
const byId=new Map(NODES.map(n=>[n.id,n]));
const cv=document.getElementById('g'),ctx=cv.getContext('2d'),tip=document.getElementById('tip');
let W=0,H=0,camX=0,camY=0,scale=1,drag=null;
function resize(){const dpr=window.devicePixelRatio||1;W=innerWidth;H=innerHeight;cv.width=W*dpr;cv.height=H*dpr;ctx.setTransform(dpr,0,0,dpr,0,0);draw();}
function toScreen(x,y){return[(x-camX)*scale+W/2,(y-camY)*scale+H/2];}
function draw(){ctx.fillStyle='#0f0f1a';ctx.fillRect(0,0,W,H);ctx.strokeStyle='rgba(148,163,184,0.22)';ctx.lineWidth=0.7;ctx.beginPath();for(const e of EDGES){const a=byId.get(e.source),b=byId.get(e.target);if(!a||!b)continue;const[x1,y1]=toScreen(a.x,a.y),[x2,y2]=toScreen(b.x,b.y);ctx.moveTo(x1,y1);ctx.lineTo(x2,y2);}ctx.stroke();ctx.font='10px ui-monospace,Menlo,monospace';ctx.textBaseline='middle';for(const n of NODES){const[sx,sy]=toScreen(n.x,n.y),r=Math.max(2,n.size*0.55*Math.sqrt(scale));ctx.fillStyle=n.color;ctx.beginPath();ctx.arc(sx,sy,r,0,Math.PI*2);ctx.fill();if(scale>0.7||n.size>9){ctx.fillStyle='#cbd5e1';ctx.fillText(n.label,sx+r+3,sy);}}}
cv.addEventListener('wheel',e=>{e.preventDefault();const f=e.deltaY<0?1.12:1/1.12;scale=Math.max(0.15,Math.min(8,scale*f));draw();},{passive:false});
cv.addEventListener('mousedown',e=>{drag={x:e.clientX,y:e.clientY,cx:camX,cy:camY};});
window.addEventListener('mouseup',()=>{drag=null;});
window.addEventListener('mousemove',e=>{if(drag){camX=drag.cx-(e.clientX-drag.x)/scale;camY=drag.cy-(e.clientY-drag.y)/scale;draw();return;}const hit=NODES.find(n=>{const[sx,sy]=toScreen(n.x,n.y);const r=Math.max(5,n.size*0.6*Math.sqrt(scale));return Math.hypot(e.clientX-sx,e.clientY-sy)<=r;});if(hit){tip.textContent=hit.label;tip.style.left=(e.clientX+10)+'px';tip.style.top=(e.clientY+10)+'px';tip.style.display='block';}else tip.style.display='none';});
window.addEventListener('resize',resize);resize();
</script></body></html>`;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {}),
          'Cache-Control': 'no-cache',
          'Content-Security-Policy': GRAPH_CSP,
        });
        res.end(html);
        return true;
      }

      // Fallback: try legacy graph.html on disk
      const htmlPath = path.join(monomindDir(d), 'graph', 'graph.html');
      const html = fs.readFileSync(htmlPath, 'utf-8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {}),
        'Cache-Control': 'no-cache',
      });
      res.end(html);
    } catch (_err) {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end(
        '<html><body style="background:#0f0f1a;color:#888;font-family:monospace;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;"><h3 style="color:#4E79A7;">No Graph Built Yet</h3><p>Run <code style="color:#00E5C8;">mcp__monomind__monograph_build</code> or click BUILD in the sidebar.</p></div></body></html>',
      );
    }
    return true;
  }

  // ------------------------------------------------------- GET /api/monograph-report
  if (req.method === 'GET' && url === '/api/monograph-report') {
    try {
      const qs = new URL(req.url, 'http://localhost').searchParams;
      const dir = qs.get('dir') || ctx.projectDir || process.cwd();
      const d = path.resolve(dir || process.cwd());
      const dbPath = path.join(monomindDir(d), 'monograph.db');
      let report = null,
        exists = false,
        stats = null;
      if (fs.existsSync(dbPath)) {
        exists = true;
        const { openDb, closeDb } = await import(
          new URL('../../../../monograph/dist/src/storage/db.js', import.meta.url).href
        );
        const db = openDb(dbPath);
        try {
          const nodeCount = db.prepare('SELECT COUNT(*) AS c FROM nodes').get().c;
          const edgeCount = db.prepare('SELECT COUNT(*) AS c FROM edges').get().c;
          const topNodes = db
            .prepare(
              `SELECT n.id, n.name, n.label, (SELECT COUNT(*) FROM edges e WHERE e.source_id=n.id OR e.target_id=n.id) AS deg FROM nodes n ORDER BY deg DESC LIMIT 20`,
            )
            .all();
          const labelDist = db
            .prepare(
              'SELECT label, COUNT(*) AS cnt FROM nodes GROUP BY label ORDER BY cnt DESC LIMIT 10',
            )
            .all();
          const dbStat = fs.statSync(dbPath);
          stats = { nodes: nodeCount, edges: edgeCount, size: dbStat.size, mtime: dbStat.mtimeMs };
          report = [
            '# Monograph Knowledge Graph',
            '',
            `## Overview`,
            `- **Nodes**: ${nodeCount.toLocaleString()}`,
            `- **Edges**: ${edgeCount.toLocaleString()}`,
            `- **Last built**: ${new Date(dbStat.mtimeMs).toLocaleString()}`,
            '',
            '## Top 20 Nodes by Degree',
            ...topNodes.map(
              (n, i) =>
                `${String(i + 1).padStart(3, ' ')}. **${n.name || n.id}** \`${n.label}\` — ${n.deg} connections`,
            ),
            '',
            '## Node Type Distribution',
            ...labelDist.map((r) => `- **${r.label}**: ${r.cnt}`),
          ].join('\n');
        } finally {
          closeDb(db);
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {}),
        'Cache-Control': 'no-cache',
      });
      res.end(JSON.stringify({ exists, report, stats }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return true;
  }

  // -------------------------------------------------- GET /api/monograph-graph
  if (req.method === 'GET' && url === '/api/monograph-graph') {
    try {
      const qs = new URL(req.url, 'http://localhost').searchParams;
      const dir = qs.get('dir') || ctx.projectDir || process.cwd();
      const d = path.resolve(dir || process.cwd());
      const dbPath = path.join(monomindDir(d), 'monograph.db');
      let nodes = [],
        edges = [];
      if (fs.existsSync(dbPath)) {
        const { execFileSync } = await import('node:child_process');
        const runSql = (sql, timeout = 10000) => {
          try {
            return JSON.parse(
              execFileSync('sqlite3', sqliteArgs(dbPath), {
                cwd: path.dirname(process.execPath), // outside every project
                encoding: 'utf-8',
                timeout,
                maxBuffer: 50 * 1024 * 1024,
                input: sqliteInput(sql),
              }) || '[]',
            );
          } catch {
            return [];
          }
        };
        const nodeLimit = Math.min(parseInt(qs.get('limit') || '500', 10), 5000);
        const labelFilter = qs.get('labels')
          ? qs
              .get('labels')
              .split(',')
              .map((s) => s.trim())
          : null;
        const rawNodes = labelFilter
          ? runSql(
              `SELECT id, name, label, file_path, community_id FROM nodes WHERE label IN (${labelFilter.map((l) => `'${l.replace(/'/g, "''")}'`).join(',')}) LIMIT 5000`,
            )
          : runSql(`SELECT id, name, label, file_path, community_id FROM nodes LIMIT 5000`);
        const rawEdges = runSql('SELECT source_id, target_id, relation FROM edges');
        const degree = new Map();
        for (const n of rawNodes) degree.set(n.id, 0);
        for (const e of rawEdges) {
          if (degree.has(e.source_id)) degree.set(e.source_id, (degree.get(e.source_id) || 0) + 1);
          if (degree.has(e.target_id)) degree.set(e.target_id, (degree.get(e.target_id) || 0) + 1);
        }
        const topNodes = labelFilter
          ? rawNodes
          : [...rawNodes]
              .sort((a, b) => (degree.get(b.id) || 0) - (degree.get(a.id) || 0))
              .slice(0, nodeLimit);
        const topIds = new Set(topNodes.map((n) => n.id));
        nodes = topNodes.map((n) => ({
          id: n.id,
          label: n.name || n.id,
          type: n.label || 'unknown',
          degree: degree.get(n.id) || 0,
        }));
        edges = rawEdges
          .filter((e) => topIds.has(e.source_id) && topIds.has(e.target_id))
          .slice(0, 2000)
          .map((e) => ({
            source: e.source_id,
            target: e.target_id,
            relation: e.relation || 'REF',
          }));
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {}),
        'Cache-Control': 'no-cache',
      });
      res.end(JSON.stringify({ nodes, edges }));
    } catch (err) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message }));
    }
    return true;
  }
  return false;
}
