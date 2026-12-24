// ── What the graph holds, for the resolvers of each language ─────────────────
// Names read per file and per directory once per build (#916), so a call never
// scans every file of its package.

import type { CFunction, Using } from '../../parsers/tree-call-walker.js';
import type { Members } from '../../parsers/type-record.js';
import type { How, Resolution, SymbolIndex } from './scope-resolution-target.js';

export const parent = (path: string): string => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
export const CPP_EXTENSIONS = ['.cpp', '.cc', '.cxx', '.hpp', '.hxx'];
export const extOf = (path: string): string => path.slice(path.lastIndexOf('.'));

/** Candidates for one call: one is resolved, several are a guess at each. */
export function pick(ids: string[], how: How): Resolution | null {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return null;
  if (unique.length === 1) return { targetId: unique[0]!, how };
  const [first, ...rest] = unique.map((targetId): Resolution => ({ targetId, how: 'name-only' }));
  return { ...first!, also: rest };
}

export interface ClassAt {
  file: string;
  id: string;
  name: string;
  how: How;
}

/** What the graph holds, read per file once. */
export class Graph {
  private dirs?: Map<string, string[]>;
  private readonly named = new Map<string, Map<string, string[]>>();
  private readonly starts = new Map<string, Map<string, number>>();
  private readonly owned = new Map<string, Map<string, Set<number>>>();
  private known?: Set<string>;
  private types?: Map<string, string[]>;
  private spaces?: Map<string, Map<string, string[]>>;
  private shared?: Using[];
  private bases?: Map<string, string[]>;
  private definitions?: Map<string, { file: string; fn: CFunction }[]>;
  private readonly reached = new Map<string, Set<string>>();
  private readonly direct = new Map<string, string[]>();
  private methods?: Map<string, { file: string; fn: CFunction }[]>;
  private classes?: Map<string, { files: string[]; members: Members[] }>;

  constructor(readonly index: SymbolIndex) {}

  ids(file: string, name: string): string[] {
    return this.index.fnIndex.get(file)?.get(name) ?? [];
  }

  /** The files beside `file`, of its language, that declare `name`; `file` first. */
  having(file: string, name: string): string[] {
    const key = `${parent(file)}\0${extOf(file)}`;
    let names = this.named.get(key);
    if (!names) {
      if (!this.dirs) {
        this.dirs = new Map();
        for (const f of [...this.index.fnIndex.keys()].sort()) {
          const dir = `${parent(f)}\0${extOf(f)}`;
          const files = this.dirs.get(dir);
          if (files) files.push(f);
          else this.dirs.set(dir, [f]);
        }
      }
      names = new Map();
      for (const f of this.dirs.get(key) ?? []) {
        for (const declared of this.index.fnIndex.get(f)?.keys() ?? []) {
          const files = names.get(declared);
          if (files) files.push(f);
          else names.set(declared, [f]);
        }
      }
      this.named.set(key, names);
    }
    const files = names.get(name) ?? [];
    return files.includes(file) ? [file, ...files.filter((f) => f !== file)] : files;
  }

  /** Every file with callables, for following a Rust path. */
  files(): Set<string> {
    this.known ??= new Set(this.index.fnIndex.keys());
    return this.known;
  }

  private startOf(file: string, id: string): number | undefined {
    let starts = this.starts.get(file);
    if (!starts) {
      starts = new Map((this.index.callables.get(file) ?? []).map((s) => [s.id, s.startLine]));
      this.starts.set(file, starts);
    }
    return starts.get(id);
  }

  /** First lines of the functions `file` declares for each type, by `type\0name`; `''` for any. */
  private ownedIn(file: string): Map<string, Set<number>> {
    let owned = this.owned.get(file);
    if (!owned) {
      owned = new Map();
      for (const { name, line, type } of this.index.records.get(file)?.owned ?? []) {
        for (const key of [`${type}\0${name}`, '']) {
          owned.set(key, (owned.get(key) ?? new Set()).add(line));
        }
      }
      this.owned.set(file, owned);
    }
    return owned;
  }

  /** The functions named `name` that `file` declares for `type`. */
  ofType(file: string, type: string, name: string): string[] {
    const lines = this.ownedIn(file).get(`${type}\0${name}`);
    if (!lines) return [];
    return this.ids(file, name).filter((id) => lines.has(this.startOf(file, id) ?? -1));
  }

  /** The files that declare functions for `type`, read once over every record. */
  filesOf(type: string): string[] {
    if (!this.types) {
      this.types = new Map();
      for (const [file, record] of this.index.records) {
        for (const owned of new Set((record.owned ?? []).map((o) => o.type))) {
          const files = this.types.get(owned);
          if (files) files.push(file);
          else this.types.set(owned, [file]);
        }
      }
    }
    return this.types.get(type) ?? [];
  }

  /** Functions named `name` in `file` that belong to no type: not a method, not in an `impl`. */
  free(file: string, name: string): string[] {
    const owned = this.ownedIn(file).get('');
    return this.ids(file, name).filter(
      (id) => !id.endsWith('_method') && !owned?.has(this.startOf(file, id) ?? -1),
    );
  }

  classIn(file: string, name: string): string | undefined {
    return this.ids(file, name).find((id) => id.endsWith('_class'));
  }

  member(classId: string, name: string): string | undefined {
    return this.index.members.get(classId)?.get(name);
  }

  /** The superclass a Java or Python class of `file` names. */
  baseOf(file: string, name: string): string | undefined {
    const classes = this.index.records.get(file)?.declarations.classes ?? {};
    const key = Object.keys(classes).find((k) => k === name || k.endsWith(`.${name}`));
    return key ? classes[key]!.extends : undefined;
  }
  /** C#: the files that declare the top-level type `name` in the namespace `space`. */
  typeFiles(space: string, name: string): string[] {
    if (!this.spaces) {
      this.spaces = new Map();
      for (const [file, record] of this.index.records) {
        for (const [declared, names] of Object.entries(record.namespaces ?? {})) {
          const byName = this.spaces.get(declared) ?? new Map<string, string[]>();
          this.spaces.set(declared, byName);
          for (const type of names) byName.set(type, [...(byName.get(type) ?? []), file]);
        }
      }
    }
    return this.spaces.get(space)?.get(name) ?? [];
  }

  /** C#: the namespaces a file declares types in. */
  spacesOf(file: string): string[] {
    return Object.keys(this.index.records.get(file)?.namespaces ?? {});
  }

  /** C#: the `using`s of a file, then the `global using`s of the repository. */
  usingsOf(file: string): Using[] {
    if (!this.shared) {
      this.shared = [...this.index.records.values()].flatMap((r) =>
        (r.usings ?? []).filter((u) => u.global),
      );
    }
    return [...(this.index.records.get(file)?.usings ?? []), ...this.shared];
  }

  /** What a Java, Python or C# class of `file` records: its base and its fields. */
  recordOf(file: string, name: string): Members | undefined {
    const classes = this.index.records.get(file)?.declarations.classes ?? {};
    const key = Object.keys(classes).find((k) => k === name || k.endsWith(`.${name}`));
    return key ? classes[key] : undefined;
  }
  /** C and C++: the functions `file` declares or defines. */
  functionsOf(file: string): CFunction[] {
    return this.index.records.get(file)?.functions ?? [];
  }

  /** The symbols named `name` in `file` whose first line is `line`. */
  idsAt(file: string, name: string, line: number): string[] {
    return this.ids(file, name).filter((id) => this.startOf(file, id) === line);
  }

  /** C and C++: every definition of a function named `name`, read once over every record. */
  definitionsOf(name: string): { file: string; fn: CFunction }[] {
    if (!this.definitions) {
      this.definitions = new Map();
      for (const [file, record] of this.index.records) {
        for (const fn of record.functions ?? []) {
          if (!fn.defined) continue;
          const found = this.definitions.get(fn.name);
          if (found) found.push({ file, fn });
          else this.definitions.set(fn.name, [{ file, fn }]);
        }
      }
    }
    return this.definitions.get(name) ?? [];
  }

  /** The file an `#include` of `file` names: beside it, else the one file whose path ends in it. */
  private included(file: string, path: string): string | undefined {
    const parts = parent(file) ? parent(file).split('/') : [];
    for (const part of path.split('/')) {
      if (part === '..') parts.pop();
      else if (part !== '.') parts.push(part);
    }
    const beside = parts.join('/');
    if (this.index.records.has(beside)) return beside;
    if (!this.bases) {
      this.bases = new Map();
      for (const f of [...this.index.records.keys()].sort()) {
        const base = f.slice(f.lastIndexOf('/') + 1);
        const files = this.bases.get(base);
        if (files) files.push(f);
        else this.bases.set(base, [f]);
      }
    }
    const tail = path.replace(/^(\.\.?\/)+/, '');
    const found = (this.bases.get(tail.slice(tail.lastIndexOf('/') + 1)) ?? []).filter(
      (f) => f === tail || f.endsWith(`/${tail}`),
    );
    return found.length === 1 ? found[0] : undefined;
  }

  /** C and C++: the files `file` includes by name, each file's `#include`s resolved once. */
  private includesOf(file: string): string[] {
    let files = this.direct.get(file);
    if (!files) {
      const paths = this.index.records.get(file)?.includes ?? [];
      files = paths.flatMap(({ path }) => this.included(file, path) ?? []);
      this.direct.set(file, files);
    }
    return files;
  }

  /** C and C++: the files `file` includes, directly or through other headers. */
  includedFiles(file: string): Set<string> {
    let reached = this.reached.get(file);
    if (reached) return reached;
    reached = new Set();
    const pending = [file];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      for (const target of this.includesOf(next)) {
        if (target !== file && !reached.has(target)) {
          reached.add(target);
          pending.push(target);
        }
      }
    }
    this.reached.set(file, reached);
    return reached;
  }
  /** C++: the definitions of the method `method` of `type`, read once over every record. */
  methodsOf(type: string, method: string): { file: string; fn: CFunction }[] {
    if (!this.methods) {
      this.methods = new Map();
      for (const [file, record] of this.index.records) {
        for (const fn of record.functions ?? []) {
          if (!fn.defined || !fn.type || !fn.method) continue;
          const key = `${fn.type}\0${fn.method}`;
          const found = this.methods.get(key);
          if (found) found.push({ file, fn });
          else this.methods.set(key, [{ file, fn }]);
        }
      }
    }
    return this.methods.get(`${type}\0${method}`) ?? [];
  }

  private classesIndex(): Map<string, { files: string[]; members: Members[] }> {
    if (!this.classes) {
      this.classes = new Map();
      for (const [file, record] of this.index.records) {
        if (!CPP_EXTENSIONS.includes(extOf(file))) continue;
        for (const [key, members] of Object.entries(record.declarations.classes)) {
          const found = this.classes.get(key) ?? { files: [], members: [] };
          this.classes.set(key, found);
          found.files.push(file);
          found.members.push(members);
        }
      }
    }
    return this.classes;
  }

  /** C++: what the files record of the classes named `name`. */
  classesNamed(name: string): Members[] {
    return this.classesIndex().get(name)?.members ?? [];
  }

  /** C++: the files that declare a class named `name`. */
  typeFilesOf(name: string): string[] {
    return this.classesIndex().get(name)?.files ?? [];
  }
}

const graphs = new WeakMap<SymbolIndex, Graph>();

/** The graph of an index, built on first use. */
export function graphOf(index: SymbolIndex): Graph {
  let graph = graphs.get(index);
  if (!graph) graphs.set(index, (graph = new Graph(index)));
  return graph;
}
