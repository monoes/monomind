/**
 * Release order: release.yml publishes what scripts/release-packages.mjs lists, in that order. The
 * list was alphabetical among the siblings, so @monoes/hooks went out before @monoes/memory and
 * monofence-ai, which its tarball pins: until those followed (or if one failed) the published hooks
 * did not install. Every package must come after the workspace packages it depends on.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  changedPackages,
  publishOrder,
  // @ts-expect-error plain .mjs script without types
} from '../../scripts/release-packages.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** No manifest can be read from the empty tree, so every package counts as changed since it. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const RUNTIME_KEYS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;

type Manifest = { name: string; private?: boolean } & Partial<
  Record<(typeof RUNTIME_KEYS)[number], Record<string, string>>
>;

/** The real workspace, read independently of the script under test. */
function realManifests(): Map<string, Manifest> {
  const dirs = [REPO_ROOT];
  const scopes = join(REPO_ROOT, 'packages');
  for (const scope of readdirSync(scopes, { withFileTypes: true })) {
    if (!scope.isDirectory()) continue;
    const dir = join(scopes, scope.name);
    if (existsSync(join(dir, 'package.json'))) dirs.push(dir);
    else
      for (const e of readdirSync(dir, { withFileTypes: true }))
        if (e.isDirectory()) dirs.push(join(dir, e.name));
  }
  return new Map(
    dirs
      .filter((d) => existsSync(join(d, 'package.json')))
      .map((d) => JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')) as Manifest)
      .filter((m) => !m.private)
      .map((m) => [m.name, m]),
  );
}

describe('publish order on the real workspace graph', () => {
  const manifests = realManifests();
  const order: string[] = changedPackages(EMPTY_TREE).map((p: { name: string }) => p.name);
  const edges = [...manifests.values()].flatMap((m) =>
    RUNTIME_KEYS.flatMap((k) => Object.entries(m[k] ?? {}))
      .filter(([dep, spec]) => spec.startsWith('workspace:') && manifests.has(dep))
      .map(([dep]) => [m.name, dep]),
  );

  it('lists every publishable package once', () => {
    expect([...order].sort()).toEqual([...manifests.keys()].sort());
  });

  it('puts every package after each workspace package it depends on', () => {
    expect(edges.length).toBeGreaterThanOrEqual(10);
    const early = edges.filter(([pkg, dep]) => order.indexOf(dep) > order.indexOf(pkg));
    expect(early.map(([pkg, dep]) => `${pkg} before ${dep}`)).toEqual([]);
  });

  it('is this order today: siblings by dependency then name, the CLI, the umbrella', () => {
    expect(order).toEqual([
      '@monoes/mcp',
      '@monoes/memory',
      '@monoes/monobrowse',
      '@monoes/monodesign',
      '@monoes/monograph',
      '@monoes/routing',
      'monofence-ai',
      '@monoes/hooks',
      '@monoes/monomindcli',
      'monomind',
    ]);
  });
});

describe('publishOrder', () => {
  const pkg = (name: string, ...deps: string[]) => ({ name, deps });

  it('follows dependencies against the alphabet, whatever order it is given', () => {
    const graph = [pkg('a', 'b'), pkg('b', 'c'), pkg('c'), pkg('d')];
    expect(publishOrder(graph)).toEqual(['c', 'b', 'a', 'd']);
    expect(publishOrder([...graph].reverse())).toEqual(['c', 'b', 'a', 'd']);
  });

  it('keeps the CLI and the umbrella after every sibling that does not need them', () => {
    const graph = [pkg('monomind', '@monoes/monomindcli'), pkg('@monoes/monomindcli'), pkg('zz')];
    expect(publishOrder(graph)).toEqual(['zz', '@monoes/monomindcli', 'monomind']);
  });

  it('ignores a dependency that is not a workspace package', () => {
    expect(publishOrder([pkg('a', 'zod')])).toEqual(['a']);
  });

  it('fails on a cycle and names it, without the packages that only lead into it', () => {
    const graph = [pkg('a', 'b'), pkg('b', 'c'), pkg('c', 'b'), pkg('d')];
    expect(() => publishOrder(graph)).toThrow('workspace dependency cycle: b -> c -> b');
  });

  it('fails on a package that depends on itself', () => {
    expect(() => publishOrder([pkg('a', 'a')])).toThrow('workspace dependency cycle: a -> a');
  });
});
