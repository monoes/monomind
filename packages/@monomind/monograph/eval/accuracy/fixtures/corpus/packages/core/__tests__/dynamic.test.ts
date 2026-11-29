// Corpus input for the accuracy gate (#873); never run as a test.
export async function checkDynamic(): Promise<boolean> {
  const { viaDynamic } = await import('../src/impl.js');
  return viaDynamic() === 5;
}
