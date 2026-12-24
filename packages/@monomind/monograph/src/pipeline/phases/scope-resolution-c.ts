// ── Calls of C ───────────────────────────────────────────────────────────────
// Resolved the way C scopes a name (#916): a function is the definition of the
// file, then one of a header the file includes, directly or through others;
// otherwise a declaration the file sees (its own or a header's) names a function
// with external linkage defined anywhere. A `static` function is seen from its
// own file only, and a name two files define without `static` gives nothing.

import type { CallSite } from './call-site-extractors.js';
import { CPP_EXTENSIONS, extOf, type Graph, pick } from './scope-resolution-graph.js';
import type { Caller, Resolution } from './scope-resolution-target.js';

export function resolveC(site: CallSite, caller: Caller, graph: Graph): Resolution | null {
  const name = site.methodName!;
  if (site.form !== 'direct' || site.local) return null;
  const here = caller.filePath;
  const definedIn = (file: string): string[] =>
    graph
      .functionsOf(file)
      .filter((fn) => fn.name === name && fn.defined)
      .flatMap((fn) => graph.idsAt(file, name, fn.line));
  const own = pick(definedIn(here), 'same-file');
  if (own) return own;
  const included = [...graph.includedFiles(here)];
  const header = pick(included.flatMap(definedIn), 'import');
  if (header) return header;
  const declared = [here, ...included].some((file) =>
    graph.functionsOf(file).some((fn) => fn.name === name && !fn.defined),
  );
  if (!declared) return null;
  const linked = graph
    .definitionsOf(name)
    .filter(
      ({ file, fn }) =>
        !fn.internal && !fn.type && !fn.space && !CPP_EXTENSIONS.includes(extOf(file)),
    )
    .flatMap(({ file, fn }) => graph.idsAt(file, name, fn.line));
  return pick(linked, 'import');
}
