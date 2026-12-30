import type { MonographEdge, MonographNode } from '../types.js';

const MAX_NODES = 2000;

// 20-color dark-friendly community palette (vivid, readable on #0d0d1a)
const COMMUNITY_COLORS = [
  '#7B61FF',
  '#00E5C8',
  '#ef4444',
  '#f59e0b',
  '#22c55e',
  '#ec4899',
  '#06b6d4',
  '#f97316',
  '#84cc16',
  '#6366f1',
  '#14b8a6',
  '#e11d48',
  '#0ea5e9',
  '#d97706',
  '#10b981',
  '#9333ea',
  '#db2777',
  '#0891b2',
  '#65a30d',
  '#a78bfa',
];

const RELATION_COLORS: Record<string, string> = {
  IMPORTS: '#3b82f6',
  CALLS: '#8b5cf6',
  EXTENDS: '#ef4444',
  IMPLEMENTS: '#f97316',
  DEFINES: '#22c55e',
  CONTAINS: '#64748b',
  CO_OCCURS: '#f59e0b',
  DESCRIBES: '#14b8a6',
  CAUSES: '#ec4899',
  PART_OF: '#06b6d4',
  RELATED_TO: '#475569',
  USES: '#84cc16',
  CONTRASTS_WITH: '#e11d48',
  REF: '#475569',
};

const TYPE_PALETTE: Record<string, string> = {
  File: '#7B61FF',
  Function: '#00E5C8',
  Class: '#f59e0b',
  Interface: '#06b6d4',
  Method: '#00E5C8',
  Variable: '#64748b',
  Module: '#ec4899',
  Section: '#22c55e',
  Concept: '#84cc16',
};

const TYPE_SHAPES: Record<string, string> = {
  File: 'dot',
  Function: 'diamond',
  Class: 'square',
  Interface: 'triangle',
  Method: 'diamond',
  Variable: 'dot',
  Module: 'hexagon',
  Section: 'dot',
  Concept: 'star',
};

function safeJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function toHtml(nodes: MonographNode[], edges: MonographEdge[]): string {
  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.sourceId, (degree.get(e.sourceId) ?? 0) + 1);
    degree.set(e.targetId, (degree.get(e.targetId) ?? 0) + 1);
  }
  const sorted = [...nodes].sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0));
  const slicedNodes = sorted.slice(0, MAX_NODES);
  const nodeIds = new Set(slicedNodes.map((n) => n.id));

  const visNodes = slicedNodes.map((n, idx) => {
    const deg = degree.get(n.id) ?? 0;
    const hasCommunity = n.communityId !== null && n.communityId !== undefined;
    const color = hasCommunity
      ? COMMUNITY_COLORS[(n.communityId ?? 0) % COMMUNITY_COLORS.length]
      : (TYPE_PALETTE[n.label] ?? '#64748b');
    const importance = (n.properties as Record<string, unknown> | undefined)?.importance as
      | number
      | undefined;
    const size = importance ? 8 + importance * 4 : Math.max(6, 6 + Math.log2(deg + 1) * 3.5);
    const shortLabel = n.name.length > 20 ? `${n.name.slice(0, 18)}…` : n.name;
    const angle = idx * 2.399963229728653;
    const radius = 26 * Math.sqrt(idx + 1);
    return {
      id: n.id,
      label: shortLabel,
      _fullName: n.name,
      color,
      size,
      shape: TYPE_SHAPES[n.label] ?? 'dot',
      _nodeType: n.label,
      _deg: deg,
      _filePath: n.filePath ?? '',
      x: Math.cos(angle) * radius,
      y: Math.sin(angle) * radius,
    };
  });

  const visEdges = edges
    .filter((e) => nodeIds.has(e.sourceId) && nodeIds.has(e.targetId))
    .map((e, i) => {
      const weight = (e as { weight?: number }).weight ?? 1;
      const color = RELATION_COLORS[e.relation] ?? RELATION_COLORS.REF;
      return {
        id: `e${i}`,
        from: e.sourceId,
        to: e.targetId,
        _label: e.relation,
        color,
        width: Math.min(1 + Math.log2(weight), 4),
      };
    });

  const nodeTypes = [...new Set(slicedNodes.map((n) => n.label))].sort();
  const relationTypes = [...new Set(visEdges.map((e) => e._label))].sort();

  const typeRows = nodeTypes
    .map((t) => {
      const sample = slicedNodes.find((n) => n.label === t);
      const color = sample
        ? COMMUNITY_COLORS[(sample.communityId ?? 0) % COMMUNITY_COLORS.length]
        : '#64748b';
      const safe = esc(t);
      return `<label class="filter-row"><input type="checkbox" data-type="${safe}" checked><div class="color-dot" style="background:${color}"></div><span>${safe}</span></label>`;
    })
    .join('');

  const relRows = relationTypes
    .map((r) => {
      const color = RELATION_COLORS[r] ?? '#475569';
      const safe = esc(r);
      return `<label class="filter-row"><input type="checkbox" data-rel="${safe}" checked><div class="color-dot" style="background:${color};border-radius:0"></div><span style="font-size:9px">${safe}</span></label>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Monograph — Knowledge Graph</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
:root{--bg:#0d0d1a;--surface:rgba(255,255,255,0.04);--border:rgba(255,255,255,0.09);--text:#e2e8f0;--muted:#64748b;--dim:#475569;--purple:#7B61FF;--teal:#00E5C8;--mono:ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;--sans:system-ui,-apple-system,'Segoe UI',sans-serif}
html,body{width:100%;height:100%;background:var(--bg);color:var(--text);overflow:hidden;font-family:var(--mono)}
#graph{position:absolute;inset:0;top:44px;background:var(--bg);overflow:hidden}
#graph canvas{width:100%;height:100%;display:block;cursor:grab}
#graph canvas.dragging{cursor:grabbing}
#topbar{position:fixed;top:0;left:0;right:0;height:44px;z-index:30;display:flex;align-items:center;gap:6px;padding:0 12px;background:rgba(13,13,26,0.97);border-bottom:1px solid var(--border)}
#topbar-title{font-family:var(--sans);font-size:11px;font-weight:700;letter-spacing:0.12em;color:var(--purple);white-space:nowrap;margin-right:4px}
#search{flex:1;max-width:240px;height:26px;background:rgba(255,255,255,0.05);border:1px solid var(--border);border-radius:3px;padding:0 8px;font-size:11px;font-family:var(--mono);color:var(--text);outline:none}
#search:focus{border-color:rgba(123,97,255,0.5);background:rgba(123,97,255,0.06)}
#search::placeholder{color:var(--dim)}
.tb-btn{height:26px;padding:0 9px;border:1px solid var(--border);border-radius:3px;background:var(--surface);font-size:9px;font-family:var(--mono);letter-spacing:0.08em;color:var(--muted);cursor:pointer;white-space:nowrap;transition:all 0.15s}
.tb-btn:hover{color:var(--text);border-color:rgba(255,255,255,0.2)}
.tb-btn.on{background:rgba(123,97,255,0.18);border-color:rgba(123,97,255,0.5);color:var(--purple)}
.tb-btn.teal.on{background:rgba(0,229,200,0.12);border-color:rgba(0,229,200,0.4);color:var(--teal)}
#stats{margin-left:auto;font-size:9px;color:var(--dim);white-space:nowrap;letter-spacing:0.05em}
#panel{position:fixed;top:44px;right:0;bottom:0;z-index:20;width:200px;background:rgba(10,10,20,0.97);border-left:1px solid var(--border);padding:12px 10px;overflow-y:auto;display:flex;flex-direction:column;gap:12px;transform:translateX(0);transition:transform 0.2s}
#panel.hidden{transform:translateX(200px)}
.ps-title{font-size:8px;letter-spacing:0.12em;color:var(--dim);text-transform:uppercase;margin-bottom:6px;font-weight:500}
.filter-row{display:flex;align-items:center;gap:6px;margin-bottom:3px;cursor:pointer;font-size:10px;color:var(--muted)}
.filter-row span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.filter-row input{cursor:pointer;accent-color:var(--purple)}
.color-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0}
.slider-row{margin-bottom:6px}
.slider-row label{display:flex;justify-content:space-between;font-size:9px;color:var(--dim);margin-bottom:3px}
.slider-row label span{color:var(--muted)}
.slider-row input[type=range]{width:100%;accent-color:var(--purple);cursor:pointer}
#infocard{position:fixed;bottom:16px;left:16px;z-index:25;background:rgba(10,10,20,0.97);border:1px solid var(--border);border-radius:4px;padding:12px 14px;max-width:280px;min-width:200px;box-shadow:0 8px 32px rgba(0,0,0,0.5);display:none}
#ic-close{float:right;cursor:pointer;color:var(--dim);font-size:14px;line-height:1}
#ic-close:hover{color:var(--text)}
#ic-type{font-size:8px;letter-spacing:0.12em;color:var(--purple);text-transform:uppercase;margin-bottom:4px}
#ic-name{font-family:var(--sans);font-size:13px;font-weight:600;color:var(--text);margin-bottom:6px;word-break:break-all}
#ic-meta{font-size:10px;color:var(--muted);line-height:1.7}
#ic-badge{display:inline-block;margin-top:6px;padding:1px 6px;border-radius:2px;font-size:9px;background:rgba(123,97,255,0.18);color:var(--purple);letter-spacing:0.06em}
#hint{position:fixed;bottom:12px;right:12px;z-index:15;font-size:9px;color:var(--dim);letter-spacing:0.06em;line-height:1.6;text-align:right;pointer-events:none}
</style>
</head>
<body>
<div id="topbar">
  <div id="topbar-title">◈ MONOGRAPH</div>
  <input id="search" type="text" placeholder="Search nodes…" autocomplete="off">
  <button class="tb-btn" id="resetBtn">RESET</button>
  <button class="tb-btn on" id="physicsBtn">PHYSICS</button>
  <button class="tb-btn" id="labelsBtn">EDGES</button>
  <button class="tb-btn" id="hierBtn">TREE</button>
  <button class="tb-btn teal on" id="panelBtn">FILTERS</button>
  <span id="stats">${visNodes.length.toLocaleString()} nodes · ${visEdges.length.toLocaleString()} edges</span>
</div>
<div id="graph"><canvas id="cv"></canvas></div>
<div id="panel">
  <div><div class="ps-title">Node Types</div>${typeRows}</div>
  <div><div class="ps-title">Relations</div>${relRows}</div>
  <div>
    <div class="ps-title">Physics</div>
    <div class="slider-row"><label>Spring length <span id="springVal">150</span></label><input id="springSlider" type="range" min="40" max="500" value="150"></div>
    <div class="slider-row"><label>Gravity <span id="gravVal">2000</span></label><input id="gravSlider" type="range" min="100" max="10000" value="2000"></div>
    <div class="slider-row"><label>Damping <span id="dampVal">0.09</span></label><input id="dampSlider" type="range" min="1" max="50" value="9"></div>
    <button class="tb-btn" id="fitBtn" style="width:100%;margin-top:4px">FIT VIEW</button>
    <button class="tb-btn" id="restabBtn" style="width:100%;margin-top:4px">RE-STABILIZE</button>
  </div>
</div>
<div id="infocard">
  <span id="ic-close">✕</span>
  <div id="ic-type"></div>
  <div id="ic-name"></div>
  <div id="ic-meta"></div>
  <div id="ic-badge"></div>
</div>
<div id="hint">Scroll: zoom · Drag: pan · Click: inspect · Double-click: focus</div>
<script>
const ALL_NODES = ${safeJson(visNodes)};
const ALL_EDGES = ${safeJson(visEdges)};
const RELATION_COLORS = ${safeJson(RELATION_COLORS)};

const byId = new Map(ALL_NODES.map(n => [n.id, Object.assign(n, { vx: 0, vy: 0, hidden: false, alpha: 1 })]));
const adj = new Map(ALL_NODES.map(n => [n.id, new Set()]));
for (const e of ALL_EDGES) { e.hidden = false; e.alpha = 0.6; adj.get(e.from)?.add(e.to); adj.get(e.to)?.add(e.from); }

const cv = document.getElementById('cv'), ctx = cv.getContext('2d');
let W = 0, H = 0, camX = 0, camY = 0, scale = 1;
let physicsOn = true, edgeLabelsOn = false, hierOn = false;
let springLen = 150, gravity = 2000, damping = 0.09, simTicks = 180;
let selectedId = null, hoveredId = null, dragMode = null, dragNode = null, dragStart = null, moved = false;

function resize() {
  const dpr = window.devicePixelRatio || 1, rect = cv.parentElement.getBoundingClientRect();
  W = rect.width; H = rect.height; cv.width = Math.max(1, W * dpr); cv.height = Math.max(1, H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); draw();
}
const toScreen = (x, y) => [(x - camX) * scale + W / 2, (y - camY) * scale + H / 2];
const toWorld = (sx, sy) => [(sx - W / 2) / scale + camX, (sy - H / 2) / scale + camY];

function fitView(nodeList) {
  const pts = (nodeList || ALL_NODES).filter(n => !n.hidden);
  if (!pts.length) return;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const n of pts) {
    if (n.x < minX) minX = n.x; if (n.x > maxX) maxX = n.x;
    if (n.y < minY) minY = n.y; if (n.y > maxY) maxY = n.y;
  }
  camX = (minX + maxX) / 2; camY = (minY + maxY) / 2;
  scale = Math.max(0.08, Math.min(2.5, Math.min(W / Math.max(120, maxX - minX + 120), H / Math.max(120, maxY - minY + 120))));
  draw();
}

function stepPhysics() {
  const active = ALL_NODES.filter(n => !n.hidden), count = active.length;
  if (!count) return;
  const repulse = gravity * 0.6, stride = count > 400 ? Math.ceil(count / 400) : 1;
  for (let i = 0; i < count; i++) {
    const a = active[i]; let fx = -a.x * 0.015, fy = -a.y * 0.015;
    for (let j = i % stride; j < count; j += stride) {
      if (i === j) continue;
      const b = active[j], dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy + 25;
      const f = (repulse * stride) / d2, inv = 1 / Math.sqrt(d2);
      fx += dx * f * inv; fy += dy * f * inv;
    }
    a.vx = (a.vx + fx * 0.05) * (1 - damping); a.vy = (a.vy + fy * 0.05) * (1 - damping);
  }
  for (const e of ALL_EDGES) {
    if (e.hidden) continue;
    const a = byId.get(e.from), b = byId.get(e.to); if (!a || !b) continue;
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, force = (d - springLen) * 0.012;
    const fx = (dx / d) * force, fy = (dy / d) * force;
    a.vx += fx; a.vy += fy; b.vx -= fx; b.vy -= fy;
  }
  for (const n of active) {
    if (n === dragNode) continue;
    n.x += Math.max(-24, Math.min(24, n.vx)); n.y += Math.max(-24, Math.min(24, n.vy));
  }
}

function applyTreeLayout() {
  const active = ALL_NODES.filter(n => !n.hidden), indeg = new Map(active.map(n => [n.id, 0]));
  for (const e of ALL_EDGES) if (!e.hidden && indeg.has(e.to)) indeg.set(e.to, indeg.get(e.to) + 1);
  const depth = new Map(), q = active.filter(n => (indeg.get(n.id) || 0) === 0).map(n => n.id);
  if (!q.length && active.length) q.push(active[0].id);
  for (const id of q) depth.set(id, 0);
  for (let qi = 0; qi < q.length; qi++) {
    const id = q[qi], d = depth.get(id);
    for (const nb of adj.get(id) || []) if (!depth.has(nb) && !byId.get(nb)?.hidden) { depth.set(nb, d + 1); q.push(nb); }
  }
  const layers = new Map();
  for (const n of active) { const lv = depth.get(n.id) ?? 0; if (!layers.has(lv)) layers.set(lv, []); layers.get(lv).push(n); }
  for (const [lv, list] of layers) list.forEach((n, idx) => { n.x = (idx - (list.length - 1) / 2) * 140; n.y = lv * 140; n.vx = 0; n.vy = 0; });
  fitView();
}

function drawShape(shape, x, y, r) {
  ctx.beginPath();
  if (shape === 'square') ctx.rect(x - r, y - r, r * 2, r * 2);
  else if (shape === 'diamond') { ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y); ctx.closePath(); }
  else if (shape === 'triangle') { ctx.moveTo(x, y - r); ctx.lineTo(x + r, y + r); ctx.lineTo(x - r, y + r); ctx.closePath(); }
  else ctx.arc(x, y, r, 0, Math.PI * 2);
}

function draw() {
  ctx.fillStyle = '#0d0d1a'; ctx.fillRect(0, 0, W, H);
  for (const e of ALL_EDGES) {
    if (e.hidden) continue;
    const a = byId.get(e.from), b = byId.get(e.to); if (!a || !b || a.hidden || b.hidden) continue;
    const [x1, y1] = toScreen(a.x, a.y), [x2, y2] = toScreen(b.x, b.y);
    ctx.globalAlpha = e.alpha; ctx.strokeStyle = e.color; ctx.lineWidth = Math.max(0.6, e.width * Math.min(1.5, scale));
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    if (edgeLabelsOn && scale > 0.55) { ctx.fillStyle = '#94a3b8'; ctx.font = '9px ui-monospace,Menlo,monospace'; ctx.fillText(e._label, (x1 + x2) / 2, (y1 + y2) / 2); }
  }
  ctx.textBaseline = 'middle';
  for (const n of ALL_NODES) {
    if (n.hidden) continue;
    const [sx, sy] = toScreen(n.x, n.y), r = Math.max(3, n.size * 0.65 * Math.sqrt(scale));
    if (sx < -40 || sx > W + 40 || sy < -40 || sy > H + 40) continue;
    ctx.globalAlpha = n.alpha; ctx.fillStyle = n.id === selectedId ? '#ffffff' : n.color;
    ctx.strokeStyle = n.id === hoveredId ? '#ffffff' : n.color; ctx.lineWidth = n.id === selectedId ? 2.5 : 1.2;
    drawShape(n.shape, sx, sy, r); ctx.fill(); ctx.stroke();
    if (scale > 0.55 || n._deg > 4 || n.id === selectedId || n.id === hoveredId) {
      ctx.fillStyle = '#e2e8f0'; ctx.font = Math.max(9, Math.round(9 + Math.log2(n._deg + 1))) + 'px ui-monospace,Menlo,monospace';
      ctx.fillText(n.label, sx + r + 4, sy);
    }
  }
  ctx.globalAlpha = 1;
}

function hitNode(sx, sy) {
  for (let i = ALL_NODES.length - 1; i >= 0; i--) {
    const n = ALL_NODES[i]; if (n.hidden) continue;
    const [nx, ny] = toScreen(n.x, n.y);
    if (Math.hypot(sx - nx, sy - ny) <= Math.max(6, n.size * 0.7 * Math.sqrt(scale))) return n;
  }
  return null;
}

function resetHighlight() { selectedId = null; for (const n of ALL_NODES) n.alpha = 1; for (const e of ALL_EDGES) e.alpha = 0.6; draw(); }
function highlightNeighbors(id) {
  selectedId = id; const nbs = new Set(adj.get(id) || []); nbs.add(id);
  for (const n of ALL_NODES) n.alpha = nbs.has(n.id) ? 1 : 0.1;
  for (const e of ALL_EDGES) e.alpha = (e.from === id || e.to === id) ? 0.9 : 0.04;
  draw();
}

function showInfoCard(node) {
  document.getElementById('ic-type').textContent = node._nodeType || '';
  document.getElementById('ic-name').textContent = node._fullName || node.label;
  const meta = document.getElementById('ic-meta'); meta.textContent = '';
  if (node._filePath) {
    const s = document.createElement('span'); s.style.color = '#00E5C8'; s.textContent = node._filePath.split('/').pop();
    const p = document.createElement('span'); p.style.cssText = 'color:#475569;font-size:9px;display:block'; p.textContent = node._filePath;
    meta.append(s, p);
  }
  const c = document.createElement('div'); c.textContent = (adj.get(node.id)?.size || 0) + ' connections'; meta.append(c);
  document.getElementById('ic-badge').textContent = node._deg + ' degree';
  document.getElementById('infocard').style.display = 'block';
}
function closeInfoCard() { document.getElementById('infocard').style.display = 'none'; resetHighlight(); }

function applyFilters() {
  const types = new Set([...document.querySelectorAll('#panel input[data-type]:checked')].map(c => c.dataset.type));
  const rels = new Set([...document.querySelectorAll('#panel input[data-rel]:checked')].map(c => c.dataset.rel));
  for (const n of ALL_NODES) n.hidden = !types.has(n._nodeType);
  for (const e of ALL_EDGES) { const a = byId.get(e.from), b = byId.get(e.to); e.hidden = !a || !b || a.hidden || b.hidden || !rels.has(e._label); }
  draw();
}

function onSearch(q) {
  if (!q) { resetHighlight(); return; }
  const lq = q.toLowerCase();
  const hits = ALL_NODES.filter(n => !n.hidden && ((n._fullName || n.label).toLowerCase().includes(lq) || (n._filePath && n._filePath.toLowerCase().includes(lq))));
  const ids = new Set(hits.map(n => n.id));
  for (const n of ALL_NODES) n.alpha = ids.has(n.id) ? 1 : 0.08;
  for (const e of ALL_EDGES) e.alpha = (ids.has(e.from) && ids.has(e.to)) ? 0.75 : 0.03;
  if (hits.length > 0 && hits.length < 20) fitView(hits); else draw();
}

const $ = id => document.getElementById(id);
$('search').addEventListener('input', e => onSearch(e.target.value));
$('resetBtn').addEventListener('click', () => { $('search').value = ''; resetHighlight(); fitView(); });
$('physicsBtn').addEventListener('click', () => { physicsOn = !physicsOn; $('physicsBtn').classList.toggle('on', physicsOn); if (physicsOn) simTicks = Math.max(simTicks, 80); });
$('labelsBtn').addEventListener('click', () => { edgeLabelsOn = !edgeLabelsOn; $('labelsBtn').classList.toggle('on', edgeLabelsOn); draw(); });
$('hierBtn').addEventListener('click', () => { hierOn = !hierOn; $('hierBtn').classList.toggle('on', hierOn); if (hierOn) { physicsOn = false; $('physicsBtn').classList.remove('on'); applyTreeLayout(); } else { physicsOn = true; $('physicsBtn').classList.add('on'); simTicks = 120; } });
$('panelBtn').addEventListener('click', () => { $('panel').classList.toggle('hidden'); $('panelBtn').classList.toggle('on', !$('panel').classList.contains('hidden')); });
$('panel').addEventListener('change', e => { if (e.target.matches('input[type=checkbox]')) applyFilters(); });
$('springSlider').addEventListener('input', e => { springLen = +e.target.value; $('springVal').textContent = springLen; simTicks = Math.max(simTicks, 60); });
$('gravSlider').addEventListener('input', e => { gravity = +e.target.value; $('gravVal').textContent = gravity; simTicks = Math.max(simTicks, 60); });
$('dampSlider').addEventListener('input', e => { damping = +e.target.value / 100; $('dampVal').textContent = damping.toFixed(2); });
$('fitBtn').addEventListener('click', () => fitView());
$('restabBtn').addEventListener('click', () => { physicsOn = true; $('physicsBtn').classList.add('on'); simTicks = 150; });
$('ic-close').addEventListener('click', closeInfoCard);

cv.addEventListener('wheel', e => { e.preventDefault(); scale = Math.max(0.08, Math.min(8, scale * (e.deltaY < 0 ? 1.12 : 1 / 1.12))); draw(); }, { passive: false });
cv.addEventListener('mousedown', e => {
  const rect = cv.getBoundingClientRect(); moved = false; dragNode = hitNode(e.clientX - rect.left, e.clientY - rect.top);
  dragMode = dragNode ? 'node' : 'pan'; dragStart = { x: e.clientX, y: e.clientY, cx: camX, cy: camY }; cv.classList.add('dragging');
});
window.addEventListener('mousemove', e => {
  const rect = cv.getBoundingClientRect(), sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  if (dragMode) {
    if (Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) > 3) moved = true;
    if (dragMode === 'pan') { camX = dragStart.cx - (e.clientX - dragStart.x) / scale; camY = dragStart.cy - (e.clientY - dragStart.y) / scale; }
    else if (dragNode) { const [wx, wy] = toWorld(sx, sy); dragNode.x = wx; dragNode.y = wy; dragNode.vx = 0; dragNode.vy = 0; }
    draw(); return;
  }
  const hit = hitNode(sx, sy), nextHover = hit ? hit.id : null;
  if (nextHover !== hoveredId) { hoveredId = nextHover; draw(); }
});
window.addEventListener('mouseup', () => { dragMode = null; dragNode = null; cv.classList.remove('dragging'); });
cv.addEventListener('click', e => { if (moved) return; const rect = cv.getBoundingClientRect(), hit = hitNode(e.clientX - rect.left, e.clientY - rect.top); if (hit) { highlightNeighbors(hit.id); showInfoCard(hit); } else closeInfoCard(); });
cv.addEventListener('dblclick', e => { const rect = cv.getBoundingClientRect(), hit = hitNode(e.clientX - rect.left, e.clientY - rect.top); if (hit) { camX = hit.x; camY = hit.y; scale = Math.max(scale, 1.4); draw(); } });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeInfoCard(); $('search').value = ''; }
  if (e.key === 'f' && e.ctrlKey) { e.preventDefault(); $('search').focus(); }
  if (e.key === 'F' && !e.ctrlKey && document.activeElement !== $('search')) fitView();
  if (e.key === 'p' && document.activeElement !== $('search')) $('physicsBtn').click();
});

function tick() { if (physicsOn && simTicks > 0) { stepPhysics(); simTicks--; draw(); } requestAnimationFrame(tick); }
window.addEventListener('resize', resize);
resize();
for (let i = 0; i < 40; i++) stepPhysics();
fitView();
requestAnimationFrame(tick);
</script>
</body>
</html>`;
}
