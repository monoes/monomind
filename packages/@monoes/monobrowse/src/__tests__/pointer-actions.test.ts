import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkElement, dragAndDrop, evaluateJs } from '../browser/actions.js';
import {
  closeBrowser,
  connectToTarget,
  findChrome,
  getCurrentTitle,
  launchBrowser,
  openUrl,
} from '../browser/browser.js';
import type { CdpClient } from '../browser/cdp.js';
import { captureSnapshot } from '../browser/snapshot.js';

function hasLocalChrome(): boolean {
  try {
    findChrome();
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasLocalChrome())('pointer and form action regressions', () => {
  let port = 0;
  let client: CdpClient | null = null;
  let sessionId = '';

  beforeAll(async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'monobrowse-ptr-'));
    port = await launchBrowser({
      port: 0,
      headless: true,
      userDataDir: profileDir,
      ownsUserDataDir: true,
    });
    const conn = await connectToTarget(port);
    client = conn.client;
    sessionId = conn.sessionId;
  }, 20_000);

  afterAll(async () => {
    if (client) {
      await closeBrowser(client, port).catch(() => undefined);
      client.close();
    }
  });

  it('drags accurately both when endpoints fit together after scrolling and when they cannot fit at once', async () => {
    const items = Array.from(
      { length: 40 },
      (_, i) =>
        `<li style="height:40px;margin:0;padding:0;list-style:none"><button id="item-${i + 1}" style="height:32px;display:block">Item${i + 1}</button></li>`,
    ).join('');
    const html =
      '<!doctype html><body style="margin:0">' +
      `<ul style="margin:0;padding:0">${items}</ul>` +
      '<script>' +
      'window.__dragLog = { down: null, up: null, scrollsWhilePressed: 0, pressed: false };' +
      'document.addEventListener("mousedown", (e) => { window.__dragLog.pressed = true; window.__dragLog.scrollsWhilePressed = 0; window.__dragLog.down = e.target.id || e.target.tagName; });' +
      'window.addEventListener("scroll", () => { if (window.__dragLog.pressed) window.__dragLog.scrollsWhilePressed++; }, { passive: true });' +
      'document.addEventListener("mouseup", (e) => { window.__dragLog.pressed = false; window.__dragLog.up = e.target.id || e.target.tagName; });' +
      '</script></body>';

    // Case 1: Item2 and Item35 are >1300px apart and cannot both be visible at once.
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    let snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const item2 = [...snap.refs.values()].find((r) => r.name === 'Item2');
    const item35 = [...snap.refs.values()].find((r) => r.name === 'Item35');
    expect(item2).toBeDefined();
    expect(item35).toBeDefined();

    await dragAndDrop(client!, sessionId, item2!, item35!);
    const farLog = (await evaluateJs(client!, sessionId, 'window.__dragLog')) as {
      down: string;
      up: string;
      scrollsWhilePressed: number;
    };
    expect(farLog.down).toBe('item-2');
    expect(farLog.up).toBe('item-35');

    // Case 2: Item12 (y≈440) and Item20 (y≈760) are 320px apart — Item20 starts off-screen,
    // but both fit in the viewport together once scrolled before pressing.
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const item12 = [...snap.refs.values()].find((r) => r.name === 'Item12');
    const item20 = [...snap.refs.values()].find((r) => r.name === 'Item20');
    expect(item12).toBeDefined();
    expect(item20).toBeDefined();

    await dragAndDrop(client!, sessionId, item12!, item20!);
    const nearLog = (await evaluateJs(client!, sessionId, 'window.__dragLog')) as {
      down: string;
      up: string;
      scrollsWhilePressed: number;
    };
    expect(nearLog.down).toBe('item-12');
    expect(nearLog.up).toBe('item-20');
    expect(nearLog.scrollsWhilePressed).toBe(0);
  });

  it('succeeds with an unread-state note when check or switch click navigates to another page', async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
      if (req.url === '/done') {
        res.end('<!doctype html><title>DONE</title><p>Completed</p>');
        return;
      }
      if (req.url === '/reloaded') {
        res.end(
          '<!doctype html><title>RELOADED</title><label><input type="checkbox" id="saved-cb" checked>Saved</label>',
        );
        return;
      }
      if (req.url === '/start-reload') {
        res.end(
          '<!doctype html><title>START_RELOAD</title><label><input type="checkbox" id="saved-cb" onchange="location=\'/reloaded\'">Saved</label>',
        );
        return;
      }
      res.end(
        '<!doctype html><title>START</title>' +
          '<label><input type="checkbox" id="nav-cb" onchange="location=\'/done\'">Accept</label>' +
          '<button id="nav-sw" role="switch" aria-checked="false" onclick="location=\'/done\'">AutoSave</button>',
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      await openUrl(client!, sessionId, `${baseUrl}/start`);
      let snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
      const navCb = [...snap.refs.values()].find((r) => r.name === 'Accept');
      expect(navCb).toBeDefined();

      const cbRes = await checkElement(client!, sessionId, navCb!, true);
      expect(cbRes).toEqual({ note: expect.stringMatching(/state could not be read/i) });
      expect(await getCurrentTitle(client!, sessionId)).toBe('DONE');

      await openUrl(client!, sessionId, `${baseUrl}/start`);
      snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
      const navSw = [...snap.refs.values()].find((r) => r.name === 'AutoSave');
      expect(navSw).toBeDefined();

      const swRes = await checkElement(client!, sessionId, navSw!, true);
      expect(swRes).toEqual({ note: expect.stringMatching(/state could not be read/i) });
      expect(await getCurrentTitle(client!, sessionId)).toBe('DONE');

      // When the destination page still renders the control in its checked state, look it up and verify.
      await openUrl(client!, sessionId, `${baseUrl}/start-reload`);
      snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
      const savedCb = [...snap.refs.values()].find((r) => r.name === 'Saved');
      expect(savedCb).toBeDefined();

      const reloadRes = await checkElement(client!, sessionId, savedCb!, true);
      expect(reloadRes).toBeUndefined();
      expect(await getCurrentTitle(client!, sessionId)).toBe('RELOADED');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('polls checkbox state across innerHTML replacement, menuitemcheckbox removal, and delayed aria-checked without clicking twice', async () => {
    const html =
      '<!doctype html><title>INIT</title>' +
      '<div id="wrap"><div role="checkbox" aria-checked="false" tabindex="0" style="width:40px;height:24px" ' +
      "onclick=\"window.__clicks.replaced++;document.getElementById('wrap').innerHTML='<div role=checkbox aria-checked=true tabindex=0 style=width:40px;height:24px>SwapOpt</div>'\">SwapOpt</div></div>" +
      '<div id="menu" role="menu"><div role="menuitemcheckbox" aria-checked="false" tabindex="0" style="width:80px;height:24px" ' +
      'onclick="window.__clicks.menu++;document.getElementById(\'menu\').remove()">ShowGrid</div></div>' +
      '<div id="delayed-cb" role="checkbox" aria-checked="false" tabindex="0" style="width:40px;height:24px" ' +
      "onclick=\"window.__clicks.async++;const el=this;setTimeout(()=>el.setAttribute('aria-checked',el.getAttribute('aria-checked')==='true'?'false':'true'),120)\">AsyncOpt</div>" +
      '<button id="busy-sw" role="switch" aria-checked="false" style="width:60px;height:24px" ' +
      'onclick="window.__clicks.busy++;this.disabled=true">BusySwitch</button>' +
      '<script>window.__clicks = { replaced: 0, menu: 0, async: 0, busy: 0 };</script>';

    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const swapOpt = [...snap.refs.values()].find((r) => r.name === 'SwapOpt');
    const showGrid = [...snap.refs.values()].find((r) => r.name === 'ShowGrid');
    const asyncOpt = [...snap.refs.values()].find((r) => r.name === 'AsyncOpt');
    const busySw = [...snap.refs.values()].find((r) => r.name === 'BusySwitch');
    expect(swapOpt).toBeDefined();
    expect(showGrid).toBeDefined();
    expect(asyncOpt).toBeDefined();
    expect(busySw).toBeDefined();

    // 1. Replaced node is looked up again and verified checked.
    expect(await checkElement(client!, sessionId, swapOpt!, true)).toBeUndefined();
    // 2. Removed menuitemcheckbox succeeds with a note that state could not be read.
    expect(await checkElement(client!, sessionId, showGrid!, true)).toEqual({
      note: expect.stringMatching(/state could not be read/i),
    });
    // 3. Async 120ms aria-checked update succeeds via polling without a second click.
    expect(await checkElement(client!, sessionId, asyncOpt!, true)).toBeUndefined();
    // 4. Control disabled by its click handler while pending is not treated as an unchanged enabled failure.
    expect(await checkElement(client!, sessionId, busySw!, true, { pollTimeoutMs: 250 })).toEqual({
      note: expect.stringMatching(/state could not be read/i),
    });

    const clicks = await evaluateJs(client!, sessionId, 'window.__clicks');
    expect(clicks).toEqual({ replaced: 1, menu: 1, async: 1, busy: 1 });
  });
});
