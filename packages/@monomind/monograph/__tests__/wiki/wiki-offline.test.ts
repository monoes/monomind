/**
 * Verifies monograph wiki LLM providers respect MONOMIND_OFFLINE / "offline": true:
 * - Remote providers (openai, anthropic, remote ollama) fail naming MONOMIND_OFFLINE.
 * - Localhost ollama stays allowed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callLLM } from '../../src/wiki/providers.js';

describe('monograph wiki providers offline mode', () => {
  const savedOffline = process.env.MONOMIND_OFFLINE;

  afterEach(() => {
    if (savedOffline === undefined) delete process.env.MONOMIND_OFFLINE;
    else process.env.MONOMIND_OFFLINE = savedOffline;
    vi.unstubAllGlobals();
  });

  it('refuses openai, anthropic, and remote ollama in offline mode without calling fetch', async () => {
    process.env.MONOMIND_OFFLINE = '1';
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(callLLM('hello', { provider: 'openai', apiKey: 'test' })).rejects.toThrow(
      /MONOMIND_OFFLINE/,
    );
    await expect(callLLM('hello', { provider: 'anthropic' })).rejects.toThrow(/MONOMIND_OFFLINE/);
    await expect(
      callLLM('hello', { provider: 'ollama', baseUrl: 'https://ollama.remote.example' }),
    ).rejects.toThrow(/MONOMIND_OFFLINE/);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still allows localhost ollama in offline mode', async () => {
    process.env.MONOMIND_OFFLINE = '1';
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      json: async () => ({ response: 'local ok' }),
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const res = await callLLM('hello', {
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
    });
    expect(res.text).toBe('local ok');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
