import { describe, expect, it } from 'vitest';
import { getReactUiHtml } from '../../src/web/react-ui.js';

describe('getReactUiHtml', () => {
  it('returns a non-empty HTML string', () => {
    const html = getReactUiHtml();
    expect(typeof html).toBe('string');
    expect(html.length).toBeGreaterThan(100);
  });

  it('includes DOCTYPE and html tags', () => {
    const html = getReactUiHtml();
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<html');
    expect(html).toContain('</html>');
  });

  it('loads no external CDN scripts or fonts', () => {
    const html = getReactUiHtml();
    expect(html).not.toMatch(/cdn\.|cdnjs\.|unpkg\.|fonts\.googleapis/i);
    expect(html).not.toMatch(/<script[^>]+src=/i);
  });

  it('includes the root mount point', () => {
    const html = getReactUiHtml();
    expect(html).toContain('id="root"');
  });

  it('includes required UI element ids', () => {
    const html = getReactUiHtml();
    expect(html).toContain('search-input');
    expect(html).toContain('search-btn');
    expect(html).toContain('analyze-btn');
    expect(html).toContain('results');
    expect(html).toContain('progress');
  });

  it('wires search and analyze endpoints inline without external runtimes', () => {
    const html = getReactUiHtml();
    expect(html).toContain('/api/search?q=');
    expect(html).toContain('/api/analyze?repoPath=');
  });
});
