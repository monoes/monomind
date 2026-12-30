export function getReactUiHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Monograph</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 900px; margin: 0 auto; padding: 2rem; background: #0d1117; color: #e6edf3; }
    input { background: #161b22; color: #e6edf3; border: 1px solid #30363d; padding: .5rem 1rem; border-radius: 6px; width: 300px; }
    button { background: #238636; color: white; border: none; padding: .5rem 1rem; border-radius: 6px; cursor: pointer; margin-left: .5rem; }
    pre { background: #161b22; padding: 1rem; border-radius: 6px; overflow: auto; font-size: .85rem; }
    .result { padding: .5rem; border-bottom: 1px solid #30363d; }
    h1 { color: #58a6ff; }
  </style>
</head>
<body>
  <div id="root">
    <h1>Monograph</h1>
    <div>
      <input id="search-input" placeholder="Search nodes..." autocomplete="off">
      <button id="search-btn">Search</button>
      <button id="analyze-btn" style="background:#1f6feb">Analyze</button>
    </div>
    <div id="results"></div>
    <pre id="progress"></pre>
  </div>
  <script>
    const searchInput = document.getElementById('search-input');
    const searchBtn = document.getElementById('search-btn');
    const analyzeBtn = document.getElementById('analyze-btn');
    const resultsEl = document.getElementById('results');
    const progressEl = document.getElementById('progress');

    async function search() {
      const q = searchInput.value.trim();
      if (!q) return;
      const res = await fetch('/api/search?q=' + encodeURIComponent(q));
      const data = await res.json();
      const list = Array.isArray(data) ? data : (data.results ?? []);
      resultsEl.textContent = '';
      for (const item of list) {
        const div = document.createElement('div');
        div.className = 'result';
        div.textContent = JSON.stringify(item);
        resultsEl.appendChild(div);
      }
    }

    function analyze() {
      progressEl.textContent = 'Connecting...\\n';
      const repoPath = encodeURIComponent(window.location.pathname === '/' ? '.' : window.location.pathname);
      const es = new EventSource('/api/analyze?repoPath=' + repoPath);
      es.onmessage = (e) => {
        try {
          const ev = JSON.parse(e.data);
          if (ev.type === 'complete') {
            progressEl.textContent += 'Done: ' + ev.nodeCount + ' nodes, ' + ev.edgeCount + ' edges\\n';
            es.close();
          } else if (ev.type === 'error') {
            progressEl.textContent += 'Error: ' + ev.error + '\\n';
            es.close();
          } else {
            progressEl.textContent += '[' + (ev.phase ?? '?') + '] ' + (ev.message ?? '') + '\\n';
          }
        } catch {}
      };
      es.onerror = () => {
        progressEl.textContent += 'Connection error\\n';
        es.close();
      };
    }

    searchBtn.addEventListener('click', search);
    searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });
    analyzeBtn.addEventListener('click', analyze);
  </script>
</body>
</html>`;
}
