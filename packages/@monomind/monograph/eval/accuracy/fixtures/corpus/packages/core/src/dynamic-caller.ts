export async function callDestructuredImport(): Promise<number> {
  const { viaDynamic } = await import('./impl.js');
  return viaDynamic();
}

export async function callImportMember(): Promise<number> {
  const loaded = await import('./impl.js');
  return loaded.viaDynamicMember();
}
