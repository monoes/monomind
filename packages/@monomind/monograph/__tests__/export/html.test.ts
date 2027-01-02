import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { toHtml } from '../../src/export/html.js';
import type { MonographEdge, MonographNode } from '../../src/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('toHtml (self-contained vis-network graph export)', () => {
  const baseNodes: MonographNode[] = [
    {
      id: 'n1',
      label: 'Class',
      name: 'AppController',
      normLabel: 'appcontroller',
      filePath: 'src/app.ts',
      communityId: 0,
      isExported: true,
    },
    {
      id: 'n2',
      label: 'Function',
      name: 'handleRequest',
      normLabel: 'handlerequest',
      filePath: 'src/handler.ts',
      communityId: 1,
      isExported: true,
    },
  ];
  const baseEdges: MonographEdge[] = [
    {
      id: 'e1',
      sourceId: 'n1',
      targetId: 'n2',
      relation: 'CALLS',
      confidence: 'EXTRACTED',
      confidenceScore: 1,
    },
  ];

  it('produces self-contained vis-network HTML with zero external CDN references', () => {
    const html = toHtml(baseNodes, baseEdges);
    expect(html).toContain('<!DOCTYPE html>');
    // The web fonts are the one outside link left; every script is inline.
    expect(html).not.toMatch(/cdn\.|cdnjs\.|unpkg\./i);
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).toContain('new vis.Network(');
    expect(html).toContain('new vis.DataSet(');
    expect(html).toContain('id="search"');
    expect(html).toContain('id="graph"');
    expect(html).toContain('id="infocard"');
    expect(html).toContain('id="panel"');
    expect(html).toContain('ALL_NODES');
    expect(html).toContain('ALL_EDGES');
    // Edges stay visible while dragging, and no option vis-network rejects.
    const options = html.slice(html.indexOf('BASE_OPTIONS = {')).split('\n};')[0];
    expect(options).toContain('zoomSpeed');
    expect(options).not.toMatch(/\brendering\s*:|hide(Edges|Nodes)OnDrag/);
  });

  it('escapes < as \\u003c in embedded JSON so </script> cannot break out', () => {
    const xssNodes: MonographNode[] = [
      {
        id: 'n-xss',
        label: 'Function',
        name: 'evil</script><script>alert(1)</script>',
        normLabel: 'evil',
        filePath: 'src/</script>bad.ts',
        communityId: 0,
        isExported: false,
      },
    ];
    const html = toHtml(xssNodes, []);
    expect(html).toContain('\\u003c/script>');
    const scriptMatches = html.match(/<\/script>/gi) ?? [];
    expect(scriptMatches).toHaveLength(2);
  });

  it('uses local vendor paths for web/ui/index.html Sigma viewer without CDN links', () => {
    const uiHtml = readFileSync(join(__dirname, '../../src/web/ui/index.html'), 'utf-8');
    expect(uiHtml).not.toMatch(/cdn\.|cdnjs\.|unpkg\.|fonts\.googleapis/i);
    expect(uiHtml).toContain('/vendor/graphology.umd.min.js');
    expect(uiHtml).toContain('/vendor/sigma.min.js');
    expect(uiHtml).toContain('new Sigma(');
  });
});
