/**
 * Embedding in the server process made every query wait behind it (about 1s
 * instead of 0.1s), so the background job runs in a process of its own.
 */
import { describe, expect, it, vi } from 'vitest';

const { jobs, passages } = vi.hoisted(() => ({ jobs: [] as string[], passages: vi.fn() }));

vi.mock('../mcp-tools/monograph/embed-job.js', () => ({
  runEmbedJob: async (dbPath: string) => {
    jobs.push(dbPath);
  },
}));
vi.mock('@monoes/monograph', () => ({
  createTransformersEmbedder: async () => ({ model: 'test-model', embedPassages: passages }),
}));

const { triggerBackgroundEmbed } = await import('../mcp-tools/monograph/semantic.js');

describe('the background embedding job', () => {
  it('runs outside the server process, one at a time', async () => {
    delete process.env.MONOGRAPH_EMBED;
    expect(triggerBackgroundEmbed('/nowhere/monograph.db')).toBe(true);
    expect(triggerBackgroundEmbed('/nowhere/monograph.db')).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(jobs).toEqual(['/nowhere/monograph.db']);
    expect(passages).not.toHaveBeenCalled();
  });
});
