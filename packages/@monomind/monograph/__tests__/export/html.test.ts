import { describe, expect, it } from 'vitest';
import { toHtml } from '../../src/export/html.js';
import type { MonographEdge, MonographNode } from '../../src/types.js';

describe('toHtml (self-contained graph export)', () => {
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

  it('produces self-contained HTML with zero external CDN references', () => {
    const html = toHtml(baseNodes, baseEdges);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).not.toMatch(/cdn\.|cdnjs\.|unpkg\.|fonts\.googleapis/i);
    expect(html).toContain('id="search"');
    expect(html).toContain('id="graph"');
    expect(html).toContain('id="infocard"');
    expect(html).toContain('id="panel"');
    expect(html).toContain('ALL_NODES');
    expect(html).toContain('ALL_EDGES');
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
    expect(scriptMatches).toHaveLength(1);
  });
});
