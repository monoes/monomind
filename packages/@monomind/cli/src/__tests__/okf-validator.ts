// Checks a bundle directory against OKF v0.3 (SPEC.md §3-§9 and §11), plus the
// producer rules this repository's exports follow. Frontmatter is parsed with a
// YAML 1.2 core-schema parser, as §4 requires.

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parseDocument } from 'yaml';

type Frontmatter = Record<string, unknown>;

export interface BundleReport {
  /** Frontmatter of each concept, by bundle path. */
  concepts: Map<string, Frontmatter>;
  /** Frontmatter of the bundle-root index.md. */
  index: Frontmatter | null;
  problems: string[];
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2}))?$/;
const ACTOR = /^([a-z][a-z0-9_.-]*:\S.*|[^/\s]+\/\S+)$/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

const isMapping = (v: unknown): v is Frontmatter =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function walk(dir: string, prefix = ''): string[] {
  return readdirSync(join(dir, prefix)).flatMap((name) => {
    const rel = posix.join(prefix, name);
    return lstatSync(join(dir, rel)).isDirectory() ? walk(dir, rel) : [rel];
  });
}

function readBundleFrontmatter(raw: string, problems: string[], where: string): Frontmatter | null {
  const lines = raw.split('\n');
  if (lines[0] !== '---') return null;
  const end = lines.indexOf('---', 1);
  if (end === -1) {
    problems.push(`${where}: unterminated frontmatter`);
    return null;
  }
  const doc = parseDocument(lines.slice(1, end).join('\n'), {
    version: '1.2',
    schema: 'core',
    uniqueKeys: true,
  });
  if (doc.errors.length) {
    problems.push(`${where}: ${doc.errors[0].message}`);
    return null;
  }
  const value: unknown = doc.toJS();
  if (!isMapping(value)) {
    problems.push(`${where}: frontmatter is not a mapping`);
    return null;
  }
  return value;
}

function checkConcept(rel: string, fm: Frontmatter, files: Set<string>, problems: string[]): void {
  const bad = (message: string) => problems.push(`${rel}: ${message}`);
  const time = (name: string, v: unknown) => {
    if (v !== undefined && !(typeof v === 'string' && TIMESTAMP.test(v))) bad(`${name} not a time`);
  };
  const uriRef = (name: string, v: unknown) => {
    if (typeof v !== 'string' || !v || /\s/.test(v)) bad(`${name} is not a URI reference`);
  };
  if (typeof fm.type !== 'string' || !fm.type.trim()) bad('no type');
  if (fm.resource !== undefined) uriRef('resource', fm.resource);
  if (fm.tags !== undefined) {
    if (!Array.isArray(fm.tags) || !fm.tags.every((t) => typeof t === 'string')) bad('tags');
  }
  if (fm.generated !== undefined) {
    const g = fm.generated;
    if (!isMapping(g) || typeof g.by !== 'string' || !ACTOR.test(g.by)) bad('generated.by');
    else time('generated.at', g.at);
  }
  if (fm.sources !== undefined) {
    if (!Array.isArray(fm.sources)) bad('sources is not a list');
    else
      for (const s of fm.sources) {
        if (!isMapping(s)) bad('sources entry');
        else uriRef('sources[].resource', s.resource);
      }
  }
  const status = fm.status;
  if (status !== undefined && !['draft', 'stable', 'deprecated'].includes(status as string))
    bad(`status ${String(status)}`);
  if (fm.superseded_by !== undefined) {
    uriRef('superseded_by', fm.superseded_by);
    if (status !== 'deprecated') bad('superseded_by without status deprecated');
    const value = String(fm.superseded_by);
    const target = SCHEME.test(value)
      ? undefined
      : posix.normalize(
          value.startsWith('/')
            ? decodeURIComponent(value.slice(1))
            : posix.join(posix.dirname(rel), decodeURIComponent(value)),
        );
    if (!target || !files.has(target)) bad(`superseded_by does not resolve: ${value}`);
  }
}

export function validateOkfBundle(dir: string): BundleReport {
  const report: BundleReport = { concepts: new Map(), index: null, problems: [] };
  const files = walk(dir);
  const present = new Set(files);
  for (const rel of files) {
    if (rel.split('/').some((part) => part.startsWith('.'))) {
      report.problems.push(`${rel}: dot entries are not part of a bundle`);
      continue;
    }
    if (lstatSync(join(dir, rel)).isSymbolicLink()) {
      report.problems.push(`${rel}: symbolic link`);
      continue;
    }
    if (!rel.endsWith('.md')) continue;
    const raw = readFileSync(join(dir, rel), 'utf-8');
    const fm = readBundleFrontmatter(raw, report.problems, rel);
    const name = posix.basename(rel);
    if (name === 'index.md' || name === 'log.md') {
      if (rel === 'index.md') report.index = fm;
      else if (raw.startsWith('---\n')) report.problems.push(`${rel}: reserved file frontmatter`);
    } else if (fm) {
      report.concepts.set(rel, fm);
      checkConcept(rel, fm, present, report.problems);
    } else report.problems.push(`${rel}: exported file without frontmatter`);
  }
  if (report.index?.okf_version !== '0.3') report.problems.push('index.md: okf_version');
  return report;
}
