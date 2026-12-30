// ── Where an imported name is defined ────────────────────────────────────────

import type { ModuleRecord } from '../../parsers/module-record.js';

export interface Definition {
  file: string;
  /** Absent when the name is the module object of `file`. */
  name?: string;
}

/** The definition behind `name` as exported by `file`, or null when not found. */
export type ExportResolver = (file: string, name: string) => Definition | null;

type Resolve = (importer: string, specifier: string) => string | null;

/**
 * Follows `export { a as b } from`, `export * from`, `export * as ns from` and
 * names imported and exported again, down to the declaring file. A module that
 * declares no ES export (CommonJS, or a language without records) is taken to
 * export its own symbols by name.
 */
export function createExportResolver(
  records: Map<string, ModuleRecord>,
  resolve: Resolve,
): ExportResolver {
  const indexCache = new WeakMap<
    ModuleRecord,
    {
      exportsByName: Map<string, ModuleRecord['exports'][number]>;
      importsByLocal: Map<string, ModuleRecord['imports'][number]>;
      stars: ModuleRecord['exports'];
    }
  >();

  const indexOf = (record: ModuleRecord) => {
    let idx = indexCache.get(record);
    if (!idx) {
      const exportsByName = new Map<string, ModuleRecord['exports'][number]>();
      const stars: ModuleRecord['exports'] = [];
      for (const e of record.exports) {
        if (e.name === '*') stars.push(e);
        else if (!exportsByName.has(e.name)) exportsByName.set(e.name, e);
      }
      const importsByLocal = new Map<string, ModuleRecord['imports'][number]>();
      for (const i of record.imports) {
        if (!i.range && !importsByLocal.has(i.local)) importsByLocal.set(i.local, i);
      }
      idx = { exportsByName, importsByLocal, stars };
      indexCache.set(record, idx);
    }
    return idx;
  };

  const follow = (
    file: string,
    specifier: string,
    imported: string,
    seen: Set<string>,
  ): Definition | null => {
    const target = resolve(file, specifier);
    if (target === null) return null;
    return imported === '*' ? { file: target } : find(target, imported, seen);
  };

  const find = (file: string, name: string, seen: Set<string>): Definition | null => {
    const key = `${file}\0${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const record = records.get(file);
    if (!record || record.exports.length === 0) return { file, name };

    const { exportsByName, importsByLocal, stars } = indexOf(record);
    const own = exportsByName.get(name);
    if (own?.specifier !== undefined) return follow(file, own.specifier, own.imported!, seen);
    if (own?.local !== undefined) {
      const bound = importsByLocal.get(own.local);
      return bound
        ? follow(file, bound.specifier, bound.imported, seen)
        : { file, name: own.local };
    }
    // `export *` never passes the default on; two sources of one name export neither.
    if (name === 'default') return null;
    const declared = new Map<string, Definition>();
    // Modules without ES exports only might export it; a declared export outranks them.
    const guessed = new Map<string, Definition>();
    for (const star of stars) {
      const definition = follow(file, star.specifier!, name, seen);
      if (!definition) continue;
      const found = records.get(definition.file)?.exports.length ? declared : guessed;
      found.set(`${definition.file}\0${definition.name}`, definition);
    }
    const found = [...(declared.size > 0 ? declared : guessed).values()];
    return found.length === 1 ? found[0]! : null;
  };

  const known = new Map<string, Definition | null>();
  return (file, name) => {
    const key = `${file}\0${name}`;
    let definition = known.get(key);
    if (definition === undefined) {
      definition = find(file, name, new Set());
      known.set(key, definition);
    }
    return definition;
  };
}
