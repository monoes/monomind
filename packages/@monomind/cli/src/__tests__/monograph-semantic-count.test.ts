/**
 * #880: counting the vectors reads the whole summary index, seconds while a
 * build writes. A query counts only when the answer can depend on it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  embeddingStatus: vi.fn(),
  createTransformersEmbedder: vi.fn(),
}));

vi.mock('../mcp-tools/monograph/embed-job.js', () => ({ runEmbedJob: async () => {} }));
vi.mock('@monoes/monograph', () => ({
  embeddingStatus: mocks.embeddingStatus,
  createTransformersEmbedder: mocks.createTransformersEmbedder,
  openDb: () => ({ pragma: () => {} }),
  closeDb: () => {},
  embedPending: async () => ({ embedded: 0, pending: 0 }),
}));

const model = { model: 'test-model', dim: 4 };
/** A database whose last build finished at `indexedAt`. */
const dbBuiltAt = (indexedAt: string) =>
  ({ prepare: () => ({ get: () => ({ value: indexedAt }) }) }) as never;

let prevEmbed: string | undefined;

async function freshSemantic() {
  vi.resetModules();
  return import('../mcp-tools/monograph/semantic.js');
}

beforeEach(() => {
  prevEmbed = process.env.MONOGRAPH_EMBED;
  delete process.env.MONOGRAPH_EMBED;
  mocks.embeddingStatus.mockReset();
  mocks.createTransformersEmbedder.mockReset();
});

afterEach(() => {
  if (prevEmbed === undefined) delete process.env.MONOGRAPH_EMBED;
  else process.env.MONOGRAPH_EMBED = prevEmbed;
});

describe('semanticEmbedder counts vectors only when it matters', () => {
  it('not with MONOGRAPH_EMBED=0', async () => {
    process.env.MONOGRAPH_EMBED = '0';
    const { semanticEmbedder } = await freshSemantic();

    expect(await semanticEmbedder(dbBuiltAt('t1'), '/db')).toBeNull();
    expect(mocks.embeddingStatus).not.toHaveBeenCalled();
  });

  it('not once the process knows it has no model', async () => {
    mocks.createTransformersEmbedder.mockResolvedValue(null);
    mocks.embeddingStatus.mockReturnValue({ total: 10, embedded: 0, model: null });
    const { semanticEmbedder } = await freshSemantic();

    expect(await semanticEmbedder(dbBuiltAt('t1'), '/db')).toBeNull(); // looks for the model
    await vi.waitFor(() => expect(mocks.createTransformersEmbedder).toHaveBeenCalled());
    expect(await semanticEmbedder(dbBuiltAt('t1'), '/db')).toBeNull();

    expect(mocks.embeddingStatus).toHaveBeenCalledTimes(1);
  });

  it('not again for a build already seen holding vectors, but again after a build', async () => {
    mocks.createTransformersEmbedder.mockResolvedValue(model);
    mocks.embeddingStatus.mockReturnValue({ total: 10, embedded: 10, model: 'test-model' });
    const { semanticEmbedder } = await freshSemantic();

    expect(await semanticEmbedder(dbBuiltAt('t1'), '/db')).toBe(model);
    expect(await semanticEmbedder(dbBuiltAt('t1'), '/db')).toBe(model);
    expect(mocks.embeddingStatus).toHaveBeenCalledTimes(1);

    expect(await semanticEmbedder(dbBuiltAt('t2'), '/db')).toBe(model);
    expect(mocks.embeddingStatus).toHaveBeenCalledTimes(2);
  });

  it('every time while a database has no vectors yet', async () => {
    mocks.createTransformersEmbedder.mockResolvedValue(model);
    mocks.embeddingStatus.mockReturnValue({ total: 10, embedded: 0, model: null });
    const { semanticEmbedder } = await freshSemantic();

    expect(await semanticEmbedder(dbBuiltAt('t1'), '/db')).toBeNull();
    expect(await semanticEmbedder(dbBuiltAt('t1'), '/db')).toBeNull();

    expect(mocks.embeddingStatus).toHaveBeenCalledTimes(2);
  });

  it('returns null below 90% coverage and enables vectors at >=90%', async () => {
    mocks.createTransformersEmbedder.mockResolvedValue(model);
    mocks.embeddingStatus.mockReturnValue({ total: 100, embedded: 1, model: 'test-model' });
    const { semanticEmbedder } = await freshSemantic();

    expect(await semanticEmbedder(dbBuiltAt('t1'), '/db')).toBeNull();

    mocks.embeddingStatus.mockReturnValue({ total: 100, embedded: 89, model: 'test-model' });
    expect(await semanticEmbedder(dbBuiltAt('t1'), '/db')).toBeNull();

    mocks.embeddingStatus.mockReturnValue({ total: 100, embedded: 90, model: 'test-model' });
    expect(await semanticEmbedder(dbBuiltAt('t1'), '/db')).toBe(model);
  });
});
