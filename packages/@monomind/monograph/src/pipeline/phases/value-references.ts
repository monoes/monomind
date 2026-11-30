// ── Functions used as values ─────────────────────────────────────────────────
// A function passed on rather than called (a handler, a callback, a member of an
// object) gets a `REFERENCES` edge, never a `CALLS` one. A name is followed to
// the function its file declares or imports; nothing is matched by name alone.

import type Database from 'better-sqlite3';
import type { ValueRecord } from '../../parsers/value-refs.js';
import { makeId } from '../../types.js';
import type { FileImports } from './module-resolution.js';
import { bindingAt } from './receiver-types.js';
import { type EnclosingSymbol, findEnclosingSymbolId } from './scope-resolution-function-index.js';

/** The `reason` of the edge from the user of a function value to the function. */
export const VALUE_REASON = 'value reference';

/** How sure a name followed to its declaration is, a little under a type's name. */
const SCORE = 0.85;

/** A file whose values are being linked. */
export interface ValueSource {
  filePath: string;
  fileNodeId: string;
  imports: FileImports;
  /** The callables of the file with their lines. */
  callables: EnclosingSymbol[] | undefined;
  lineOffsets: number[];
}

export function valueReferenceWriter(
  db: Database.Database,
  fnIndex: Map<string, Map<string, string[]>>,
): (source: ValueSource, values: ValueRecord[]) => void {
  // A pair already linked by a call says more than a reference would. `+` keeps
  // SQLite on the source index instead of walking every call.
  const insert = db.prepare(
    `INSERT OR IGNORE INTO edges
       (id, source_id, target_id, relation, confidence, confidence_score, reason)
     SELECT @id, @source, @target, 'REFERENCES', 'EXTRACTED', ${SCORE}, '${VALUE_REASON}'
     WHERE NOT EXISTS (SELECT 1 FROM edges WHERE source_id = @source AND +target_id = @target
       AND +relation = 'CALLS' AND confidence != 'AMBIGUOUS')`,
  );
  const functions = (file: string, name: string): string[] =>
    fnIndex
      .get(file)
      ?.get(name)
      ?.filter((id) => id.endsWith('_function')) ?? [];

  /** The function a value names, declared in the file or imported into it. */
  const targetOf = (source: ValueSource, value: ValueRecord): string | undefined => {
    if (value.declared) {
      const named = functions(source.filePath, value.name);
      const [first, last] = value.declared;
      const exact = source.callables?.find(
        (s) => s.startLine === first && s.endLine === last && named.includes(s.id),
      );
      return exact?.id ?? (named.length === 1 ? named[0] : undefined);
    }
    const bound = bindingAt(source.imports, value.name, value.at);
    if (!bound?.file || !bound.name || bound.typeOnly) return undefined;
    return functions(bound.file, bound.name)[0];
  };

  return (source, values) => {
    for (const value of values) {
      const target = targetOf(source, value);
      if (!target) continue;
      const user =
        findEnclosingSymbolId(source.callables, source.lineOffsets, value.at, value.within) ??
        source.fileNodeId;
      if (user === target) continue;
      insert.run({ id: makeId(user, target, 'value_ref'), source: user, target });
    }
  };
}
