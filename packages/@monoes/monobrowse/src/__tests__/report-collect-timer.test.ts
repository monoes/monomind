import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CdpClient } from '../browser/cdp.js';

vi.mock('../browser/browser.js', () => ({
  openUrl: vi.fn(async () => {}),
  waitForLoad: vi.fn(async () => {}),
  getCurrentUrl: vi.fn(async () => 'https://example.test'),
  getCurrentTitle: vi.fn(async () => 'Example'),
}));

vi.mock('../browser/console-log.js', () => ({
  setupConsoleCapture: vi.fn(),
  enableConsoleCapture: vi.fn(async () => {}),
  clearConsoleMessages: vi.fn(),
  clearPageErrors: vi.fn(),
  getConsoleMessages: vi.fn(() => []),
  getPageErrors: vi.fn(() => []),
}));

vi.mock('../browser/network.js', () => ({
  startRequestCapture: vi.fn(),
  clearCapturedRequests: vi.fn(),
  getCapturedRequests: vi.fn(() => []),
}));

vi.mock('../browser/vitals.js', () => ({
  collectVitals: vi.fn(async () => ({})),
}));

vi.mock('../browser/screenshot.js', () => ({
  captureScreenshot: vi.fn(async () => ({ dataUrl: 'data:image/png;base64,AA==' })),
}));

vi.mock('../browser/actions.js', () => ({
  evaluateJs: vi.fn(async () => ({ width: 800, height: 600 })),
}));

vi.mock('../report/collect-a11y.js', () => ({
  collectA11y: vi.fn(async () => ({ findings: [], structure: [] })),
}));

const { collect } = await import('../report/collect.js');

describe('collect navigation timeout cleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('leaves no pending navigation timer after a fast page load', async () => {
    const client = {
      on: vi.fn(() => () => {}),
      send: vi.fn(async () => ({})),
    } as unknown as CdpClient;

    await collect(client, 'S1', {
      url: 'https://example.test',
      loadTimeoutMs: 20_000,
      vitalsWaitMs: 0,
    });

    expect(vi.getTimerCount()).toBe(0);
  });
});
