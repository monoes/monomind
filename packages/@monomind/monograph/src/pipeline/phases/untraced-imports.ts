// ── Imports no call was traced through (#875) ────────────────────────────────

import type Database from 'better-sqlite3';
import type { ModuleRecord } from '../../parsers/module-record.js';
import type { BoundImport, FileImports } from './module-resolution.js';

/**
 * Collects, per symbol and per file, the files that import it in a way no call
 * was traced from: passed as a value, handed on as a module object, or not
 * followed to a definition. Impact reports such a symbol as possibly incomplete
 * instead of unused.
 */
export class UntracedImports {
  private readonly importers = new Map<string, Set<string>>();

  constructor(
    private readonly fnIndex: Map<string, Map<string, string[]>>,
    private readonly fileIds: Map<string, string>,
  ) {}

  private add(nodeId: string | undefined, importer: string): void {
    if (!nodeId) return;
    let files = this.importers.get(nodeId);
    if (!files) {
      files = new Set();
      this.importers.set(nodeId, files);
    }
    files.add(importer);
  }

  /**
   * `through` are the bindings the file's calls resolved by, `reached` the files
   * those calls land in: a class is traced by a call into its file, such as a
   * method called on a typed receiver. A name the file only exports again is
   * traced to that file's own importers.
   */
  collect(
    importer: string,
    imports: FileImports,
    through: Set<BoundImport>,
    reached: Set<string>,
    record: ModuleRecord | undefined,
  ): void {
    const exported = new Set(record?.exports.map((entry) => entry.local));
    for (const [local, bindings] of imports.bindings) {
      for (const binding of bindings) {
        const { module, file, name, typeOnly, range } = binding;
        if (!module || typeOnly || through.has(binding) || file === importer) continue;
        if (!range && exported.has(local)) continue;
        if (!file || !name) {
          // A module object, or a name that could not be followed to its declaration.
          this.add(this.fileIds.get(file ?? module), importer);
          continue;
        }
        const ids = this.fnIndex.get(file)?.get(name) ?? [];
        if (reached.has(file) && ids.some((id) => id.endsWith('_class'))) continue;
        for (const id of ids) this.add(id, importer);
      }
    }
  }

  /** Stored on the node, as `untracedImporters`. */
  write(db: Database.Database): void {
    const patch = db.prepare(
      `UPDATE nodes SET properties = json_patch(COALESCE(properties, '{}'), ?) WHERE id = ?`,
    );
    for (const [nodeId, files] of this.importers) {
      patch.run(JSON.stringify({ untracedImporters: [...files].sort() }), nodeId);
    }
  }
}
