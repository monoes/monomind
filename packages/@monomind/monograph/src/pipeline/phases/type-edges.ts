// ── Heritage and type edges (#877) ───────────────────────────────────────────
// Follows the names a module's heritage clauses and annotations use, through
// the import map, to the class, interface, type or enum they declare. A name
// that resolves to no symbol of the repository gets no edge.

import type Database from 'better-sqlite3';
import type { TypeUse } from '../../parsers/type-uses.js';
import { makeId } from '../../types.js';
import type { Definition } from './export-resolution.js';
import type { FileImports, ModuleLinks } from './module-resolution.js';
import { bindingAt } from './receiver-types.js';

/** The `reason` of the edge from the user of a type, by name, to the type. */
export const TYPE_REASON = 'type reference';

interface Declared {
  id: string;
  label: string;
  name: string;
  file: string;
  start: number;
  end: number;
}

type Relation = 'EXTENDS' | 'IMPLEMENTS' | 'REFERENCES';

/** How sure a name followed through the imports is, as for resolved imports. */
const SCORE = 0.9;

/** The symbols a type name can mean, preferred first. */
const TARGETS: Record<Relation, string[]> = {
  EXTENDS: ['Class', 'Interface'],
  IMPLEMENTS: ['Interface', 'Class'],
  REFERENCES: ['Interface', 'Class', 'Enum'],
};

/** Of two symbols spanning the same lines, the more specific one holds a use. */
const RANK: Record<string, number> = { Class: 1, Interface: 1, Enum: 1, Variable: 2 };

const span = (s: Declared): number => s.end - s.start;
const holds = (s: Declared, line: number): boolean => line >= s.start && line <= s.end;

/** The symbols of the graph by file, narrowest first. */
class Symbols {
  private readonly files = new Map<string, Declared[]>();
  /** The symbols a type name can mean, by file and name. */
  private readonly types = new Map<string, Declared[]>();

  constructor(db: Database.Database) {
    const rows = db
      .prepare(
        `SELECT id, label, name, file_path AS file, start_line AS start, end_line AS "end"
         FROM nodes WHERE label IN
           ('Function', 'Method', 'Constructor', 'Class', 'Interface', 'Enum', 'Variable')
           AND file_path IS NOT NULL AND start_line IS NOT NULL AND end_line IS NOT NULL`,
      )
      .all() as Declared[];
    const add = (into: Map<string, Declared[]>, key: string, row: Declared): void => {
      const list = into.get(key);
      if (list) list.push(row);
      else into.set(key, [row]);
    };
    for (const row of rows) {
      add(this.files, row.file, row);
      if (TARGETS.REFERENCES.includes(row.label)) add(this.types, `${row.file}\0${row.name}`, row);
    }
    for (const list of this.files.values())
      list.sort((a, b) => span(a) - span(b) || (RANK[a.label] ?? 0) - (RANK[b.label] ?? 0));
  }

  /** The innermost symbol around `line`. */
  around(file: string, line: number): Declared | undefined {
    return this.files.get(file)?.find((s) => holds(s, line));
  }

  /** The class or interface spanning exactly these lines. */
  owner(file: string, [start, end]: [number, number]): Declared | undefined {
    return this.files
      .get(file)
      ?.find((s) => s.start === start && s.end === end && TARGETS.EXTENDS.includes(s.label));
  }

  /**
   * The declarations of `name` in `file` visible at `line` (none: from another
   * file, so top-level ones), keeping those of the narrowest scope. `local` is
   * true when that scope is inside a symbol rather than the module.
   */
  visible(file: string, name: string, line?: number): { found: Declared[]; local: boolean } {
    const list = this.files.get(file) ?? [];
    let found: Declared[] = [];
    let width = Number.POSITIVE_INFINITY;
    for (const symbol of this.types.get(`${file}\0${name}`) ?? []) {
      const scope = list.find(
        (s) => span(s) > span(symbol) && s.start <= symbol.start && s.end >= symbol.end,
      );
      if (scope && (line === undefined || !holds(scope, line))) continue;
      const within = scope ? span(scope) : Number.POSITIVE_INFINITY;
      if (within < width) found = [];
      else if (within > width) continue;
      width = within;
      found.push(symbol);
    }
    return { found, local: width !== Number.POSITIVE_INFINITY };
  }
}

const pick = (found: Declared[], relation: Relation): Declared | undefined => {
  for (const label of TARGETS[relation]) {
    const match = found.find((s) => s.label === label);
    if (match) return match;
  }
  return undefined;
};

/** The declaration a use in `file` names, if the repository has one. */
function targetOf(
  use: TypeUse,
  file: string,
  symbols: Symbols,
  links: ModuleLinks,
  imports: FileImports,
): Declared | undefined {
  const relation = use.heritage ?? 'REFERENCES';
  const parts = use.name.split('.');
  let definition: Definition | null;
  if (use.module !== undefined) {
    const module = links.resolve(file, use.module);
    definition = module ? { file: module } : null;
  } else {
    const first = parts.shift()!;
    // A declaration inside the surrounding symbols hides an import of the name.
    const near = symbols.visible(file, first, use.line);
    if (near.local && parts.length === 0) return pick(near.found, relation);
    const bound = bindingAt(imports, first, use.at);
    if (!bound) definition = { file, name: first };
    else definition = bound.file ? { file: bound.file, name: bound.name } : null;
  }
  while (definition && definition.name === undefined && parts.length > 0)
    definition = links.exportOf(definition.file, parts.shift()!);
  if (!definition?.name) return undefined;
  const line = definition.file === file ? use.line : undefined;
  const { found } = symbols.visible(definition.file, definition.name, line);
  // What is left after a type's name can only be a member of an enum.
  return pick(parts.length > 0 ? found.filter((s) => s.label === 'Enum') : found, relation);
}

/** Writes `EXTENDS`, `IMPLEMENTS` and type-reference `REFERENCES` edges. */
export function writeTypeEdges(
  db: Database.Database,
  links: ModuleLinks,
  fileIds: Map<string, string>,
  importsOf: (fileId: string) => FileImports,
  onlyFiles?: ReadonlySet<string>,
): void {
  const symbols = new Symbols(db);
  const heritage = new Map<string, [string, string, Relation]>();
  const references = new Map<string, [string, string]>();

  for (const [file, record] of links.records) {
    if (onlyFiles && !onlyFiles.has(file)) continue;
    const fileNodeId = fileIds.get(file);
    if (!fileNodeId) continue;
    const imports = importsOf(fileNodeId);
    for (const use of record.types) {
      const target = targetOf(use, file, symbols, links, imports);
      if (!target) continue;
      if (use.heritage) {
        const source = symbols.owner(file, use.of!)?.id;
        if (source && source !== target.id)
          heritage.set(`${source}\0${target.id}\0${use.heritage}`, [
            source,
            target.id,
            use.heritage,
          ]);
        continue;
      }
      // A type naming itself, and its members naming it, are not users of it.
      if (target.file === file && holds(target, use.line)) continue;
      const source = symbols.around(file, use.line)?.id ?? fileNodeId;
      references.set(`${source}\0${target.id}`, [source, target.id]);
    }
  }
  // A heritage edge already says more than a reference between the same two.
  for (const [source, target] of heritage.values()) references.delete(`${source}\0${target}`);

  const insert = db.prepare(
    `INSERT OR IGNORE INTO edges
       (id, source_id, target_id, relation, confidence, confidence_score, reason)
     SELECT @id, @source, @target, @relation, 'EXTRACTED', ${SCORE}, @reason
     WHERE NOT EXISTS (SELECT 1 FROM edges
       WHERE source_id = @source AND +target_id = @target AND +relation = @relation)`,
  );
  const add = (source: string, target: string, relation: Relation, reason: string | null) => {
    const id = makeId(source, target, relation === 'REFERENCES' ? 'type_ref' : relation);
    insert.run({ id, source, target, relation, reason });
  };
  db.transaction(() => {
    for (const edge of heritage.values()) add(...edge, null);
    for (const [source, target] of references.values())
      add(source, target, 'REFERENCES', TYPE_REASON);
  })();
}
