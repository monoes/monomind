/**
 * The rows that define a name. A Process borrows the name of its entry symbol
 * (#874) and an ORM Entity that of its class: neither is a second definition.
 */
export function definitionsAmong(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  let found = rows;
  for (const echo of ['Process', 'Entity']) {
    const rest = found.filter((r) => r.label !== echo);
    if (rest.length > 0) found = rest;
  }
  return found;
}
