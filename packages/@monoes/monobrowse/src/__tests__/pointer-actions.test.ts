import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkElement, clickElement, dragAndDrop, evaluateJs } from '../browser/actions.js';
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

// reason: needs an installed Chrome; CI runs it where one is present.
describe.skipIf(!hasLocalChrome())('pointer and form action regressions', () => {
  let port = 0;
  let client: CdpClient | null = null;
  let sessionId = '';
  let profileDir = '';

  beforeAll(async () => {
    profileDir = mkdtempSync(join(tmpdir(), 'monobrowse-ptr-'));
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
    if (port) await closeBrowser(client, port).catch(() => undefined);
    client?.close();
    if (profileDir) rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 });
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
      if (req.url === '/unrelated') {
        res.end(
          '<!doctype html><title>UNRELATED</title>' +
            '<label><input type="checkbox" id="saved-cb" checked>Saved</label>' +
            '<button id="agree" role="switch" aria-checked="true">Agree</button>',
        );
        return;
      }
      if (req.url === '/start-same-id') {
        res.end(
          '<!doctype html><title>START_SAME_ID</title>' +
            '<label><input type="checkbox" id="saved-cb" onchange="location=\'/unrelated\'">Saved</label>' +
            '<button id="agree" role="switch" aria-checked="false" onclick="location=\'/unrelated\'">Agree</button>',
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

      // A control with the same id/role/name on a different page after navigation must not be reported as confirmed.
      await openUrl(client!, sessionId, `${baseUrl}/start-same-id`);
      snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
      const agreeSw = [...snap.refs.values()].find((r) => r.name === 'Agree');
      expect(agreeSw).toBeDefined();

      const agreeRes = await checkElement(client!, sessionId, agreeSw!, true);
      expect(agreeRes).toEqual({ note: expect.stringMatching(/state could not be read/i) });
      expect(await getCurrentTitle(client!, sessionId)).toBe('UNRELATED');

      await openUrl(client!, sessionId, `${baseUrl}/start-same-id`);
      snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
      const savedCb = [...snap.refs.values()].find((r) => r.name === 'Saved');
      expect(savedCb).toBeDefined();

      const reloadRes = await checkElement(client!, sessionId, savedCb!, true);
      expect(reloadRes).toEqual({ note: expect.stringMatching(/state could not be read/i) });
      expect(await getCurrentTitle(client!, sessionId)).toBe('UNRELATED');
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

  it('clicks a wrapped inline link inside one of its real line boxes, including with --force', async () => {
    const html =
      '<!doctype html><title>INIT</title>' +
      '<p id="para" style="width:200px;line-height:40px;font-size:16px;margin:20px">' +
      '<span id="lead" style="display:inline-block;width:150px">lead</span>' +
      '<a id="wrap-link" href="#hit" onclick="window.__linkHits=(window.__linkHits||0)+1;document.title=\'LINK_\'+window.__linkHits;return false">' +
      '<span style="display:inline-block;width:40px">one</span> <span style="display:inline-block;width:40px">two</span>' +
      '</a></p>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const link = [...snap.refs.values()].find((r) => r.role.toLowerCase() === 'link');
    expect(link).toBeDefined();

    await clickElement(client!, sessionId, link!);
    expect(await getCurrentTitle(client!, sessionId)).toBe('LINK_1');

    await clickElement(client!, sessionId, link!, { force: true });
    expect(await getCurrentTitle(client!, sessionId)).toBe('LINK_2');
  });

  it('rejects an overlay inside an ancestor label when targeting another interactive element inside the label', async () => {
    const html =
      '<!doctype html><title>INIT</title>' +
      '<label style="position:relative;display:inline-block;padding:10px">' +
      '<input id="lbl-cb" type="checkbox">' +
      '<button id="help-btn" type="button" onclick="document.title=\'HELP_CLICKED\'">Help</button>' +
      '<span id="lbl-cover" style="position:absolute;inset:0"></span>' +
      '</label>' +
      '<label style="position:relative;display:inline-block;padding:10px;margin-left:20px">' +
      '<input id="styled-cb" type="checkbox">' +
      '<span id="styled-box" style="position:absolute;inset:0"></span>Agree' +
      '</label>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId);
    const helpBtn = [...snap.refs.values()].find((r) => r.role === 'button' && r.name === 'Help');
    const helpText = [...snap.refs.values()].find(
      (r) => r.role === 'StaticText' && r.name === 'Help',
    );
    const styledCb = [...snap.refs.values()].find(
      (r) => r.role === 'checkbox' && r.name === 'Agree',
    );
    expect(helpBtn).toBeDefined();
    expect(helpText).toBeDefined();
    expect(styledCb).toBeDefined();

    await expect(clickElement(client!, sessionId, helpBtn!)).rejects.toThrow(/span#lbl-cover/);
    await expect(clickElement(client!, sessionId, helpText!)).rejects.toThrow(/span#lbl-cover/);
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("lbl-cb").checked')).toBe(
      false,
    );
    expect(await getCurrentTitle(client!, sessionId)).toBe('INIT');

    // The labelled control itself still accepts hits routed through its ancestor label.
    await expect(checkElement(client!, sessionId, styledCb!, true)).resolves.toBeUndefined();
    expect(
      await evaluateJs(client!, sessionId, 'document.getElementById("styled-cb").checked'),
    ).toBe(true);
  });

  it('rescrolls an in-viewport target covered by a sticky header to the centre once before failing', async () => {
    const html =
      '<!doctype html><title>INIT</title><body style="margin:0">' +
      '<div id="hdr" style="position:fixed;top:0;left:0;right:0;height:90px;z-index:50;background:#333">Header</div>' +
      '<div style="height:300px">top</div>' +
      '<button id="under-hdr" style="height:30px" onclick="document.title=\'RESCROLLED_OK\'">UnderHeader</button>' +
      '<div style="height:2000px">bottom</div></body>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    await evaluateJs(
      client!,
      sessionId,
      'const r = document.getElementById("under-hdr").getBoundingClientRect(); window.scrollBy(0, r.top - 20);',
    );
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const btn = [...snap.refs.values()].find((r) => r.name === 'UnderHeader');
    expect(btn).toBeDefined();

    await clickElement(client!, sessionId, btn!);
    expect(await getCurrentTitle(client!, sessionId)).toBe('RESCROLLED_OK');
  });

  it('checks and unchecks visually hidden checkboxes and switches via visible label or JS click, honours --force, and rejects disabled or modal-covered controls', async () => {
    const html =
      '<!doctype html><title>INIT</title><body style="margin:8px">' +
      '<div><input type="checkbox" id="t" style="position:absolute;left:-9999px">' +
      '<label for="t" onclick="window.__lblHits=(window.__lblHits||0)+1">Opt</label></div>' +
      '<div style="position:relative;height:24px;margin-top:8px">' +
      '<input type="checkbox" id="op-cb" aria-label="OpacityOpt" style="opacity:0;width:20px;height:20px;margin:0">' +
      '<span style="position:absolute;left:0;top:0;width:20px;height:20px"></span></div>' +
      '<div style="margin-top:8px">' +
      '<input type="checkbox" role="switch" id="sw-lbl" style="position:absolute;left:-9999px">' +
      '<label for="sw-lbl" onclick="window.__swLblHits=(window.__swLblHits||0)+1">DarkSwitch</label></div>' +
      '<div style="position:relative;height:24px;margin-top:8px">' +
      '<button id="sw-op" role="switch" aria-checked="false" style="opacity:0;width:36px;height:20px" ' +
      "onclick=\"this.setAttribute('aria-checked',this.getAttribute('aria-checked')==='true'?'false':'true')\">SilentSwitch</button>" +
      '<span style="position:absolute;left:0;top:0;width:36px;height:20px"></span></div>' +
      '<div><input type="checkbox" id="dis-h1" disabled style="position:absolute;left:-9999px"><label for="dis-h1">DisLbl</label></div>' +
      '<div style="position:relative;height:24px">' +
      '<input type="checkbox" id="dis-h2" aria-label="DisOp" disabled style="opacity:0;width:20px;height:20px;margin:0">' +
      '<span style="position:absolute;left:0;top:0;width:20px;height:20px"></span></div>' +
      '<input type="checkbox" id="zero-cb" aria-label="ZeroOpt" style="width:0;height:0;margin:0;padding:0;border:0;appearance:none">' +
      '<div style="position:relative;width:20px;height:20px"><input type="checkbox" id="styled-n" aria-label="StyledNoLbl" style="width:20px;height:20px;margin:0"><span style="position:absolute;inset:0"></span></div>' +
      '</body>';

    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const opt = [...snap.refs.values()].find((r) => r.name === 'Opt');
    const opCb = [...snap.refs.values()].find((r) => r.name === 'OpacityOpt');
    const darkSw = [...snap.refs.values()].find((r) => r.name === 'DarkSwitch');
    const silentSw = [...snap.refs.values()].find((r) => r.name === 'SilentSwitch');
    const disLbl = [...snap.refs.values()].find((r) => r.name === 'DisLbl');
    const disOp = [...snap.refs.values()].find((r) => r.name === 'DisOp');
    const zeroOpt = [...snap.refs.values()].find((r) => r.name === 'ZeroOpt');
    const styledNoLbl = [...snap.refs.values()].find((r) => r.name === 'StyledNoLbl');
    expect(
      opt && opCb && darkSw && silentSw && disLbl && disOp && zeroOpt && styledNoLbl,
    ).toBeTruthy();

    // Off-screen checkbox with visible label clicks the label, and also works with --force.
    await checkElement(client!, sessionId, opt!, true);
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("t").checked')).toBe(true);
    expect(await evaluateJs(client!, sessionId, 'window.__lblHits')).toBe(1);
    await checkElement(client!, sessionId, opt!, false);
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("t").checked')).toBe(
      false,
    );
    await checkElement(client!, sessionId, opt!, true, { force: true });
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("t").checked')).toBe(true);
    await checkElement(client!, sessionId, opt!, false, { force: true });
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("t").checked')).toBe(
      false,
    );

    // Transparent input under sibling span with no label works with and without --force.
    await checkElement(client!, sessionId, opCb!, true);
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("op-cb").checked')).toBe(
      true,
    );
    await checkElement(client!, sessionId, opCb!, false);
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("op-cb").checked')).toBe(
      false,
    );
    await checkElement(client!, sessionId, opCb!, true, { force: true });
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("op-cb").checked')).toBe(
      true,
    );
    await checkElement(client!, sessionId, opCb!, false, { force: true });
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("op-cb").checked')).toBe(
      false,
    );

    // Visually hidden switch controls (with visible label and without label) toggle too.
    await checkElement(client!, sessionId, darkSw!, true);
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("sw-lbl").checked')).toBe(
      true,
    );
    expect(await evaluateJs(client!, sessionId, 'window.__swLblHits')).toBe(1);
    await checkElement(client!, sessionId, darkSw!, false);
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("sw-lbl").checked')).toBe(
      false,
    );
    await checkElement(client!, sessionId, silentSw!, true);
    expect(
      await evaluateJs(
        client!,
        sessionId,
        'document.getElementById("sw-op").getAttribute("aria-checked")',
      ),
    ).toBe('true');
    await checkElement(client!, sessionId, silentSw!, false, { force: true });
    expect(
      await evaluateJs(
        client!,
        sessionId,
        'document.getElementById("sw-op").getAttribute("aria-checked")',
      ),
    ).toBe('false');

    // Disabled visually hidden controls still fail even with --force.
    await expect(checkElement(client!, sessionId, disLbl!, true)).rejects.toThrow(
      /disabled|did not change|remained/i,
    );
    await expect(checkElement(client!, sessionId, disOp!, true, { force: true })).rejects.toThrow(
      /disabled|did not change|remained/i,
    );

    // Already in the wanted state: nothing to do, even when disabled or covered.
    await checkElement(client!, sessionId, disLbl!, false);
    await checkElement(client!, sessionId, disOp!, false);
    const cover = `document.getElementById("dis-h2").checked = true; document.body.insertAdjacentHTML("beforeend", '<div id="cover" style="position:fixed;inset:0"></div>')`;
    await evaluateJs(client!, sessionId, cover);
    await checkElement(client!, sessionId, disOp!, true);
    await evaluateJs(client!, sessionId, 'document.getElementById("cover").remove()');

    // Zero-size and own-styling-covered checkboxes without labels work too.
    await checkElement(client!, sessionId, zeroOpt!, true);
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("zero-cb").checked')).toBe(
      true,
    );
    await checkElement(client!, sessionId, styledNoLbl!, true);
    expect(
      await evaluateJs(client!, sessionId, 'document.getElementById("styled-n").checked'),
    ).toBe(true);

    // Unrelated modal overlay covering the page still fails without --force, and works with --force.
    await evaluateJs(
      client!,
      sessionId,
      'const m=document.createElement("div");m.id="modal-veil";m.style.cssText="position:fixed;inset:0;z-index:999;background:rgba(0,0,0,0.4)";document.body.appendChild(m);',
    );
    await expect(checkElement(client!, sessionId, opt!, true)).rejects.toThrow(/div#modal-veil/);
    await expect(checkElement(client!, sessionId, opCb!, true)).rejects.toThrow(/div#modal-veil/);
    await checkElement(client!, sessionId, opt!, true, { force: true });
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("t").checked')).toBe(true);
    await checkElement(client!, sessionId, opCb!, true, { force: true });
    expect(await evaluateJs(client!, sessionId, 'document.getElementById("op-cb").checked')).toBe(
      true,
    );
  });

  it('detects a covered drag target before pressing when possible, and cancels post-press drag failures without clicking source or any other element', async () => {
    // 1. Review case: <button id=src onclick=...>Card</button>, drop zone under sibling transparent overlay.
    const siblingOverlayHtml =
      '<!doctype html><body style="margin:8px" onclick="window.__clicks.push(\'body\')">' +
      '<div id="wrap" onclick="window.__clicks.push(\'wrap\')">' +
      '<button id="src" onclick="window.__clicks.push(\'src\')" onmousedown="window.__downs++">Card</button>' +
      '<div style="position:relative;width:120px;height:60px;margin-top:12px">' +
      '<button id="drop" style="width:120px;height:60px" onclick="window.__clicks.push(\'drop\')">Drop</button>' +
      '<div id="veil" style="position:absolute;inset:0" onclick="window.__clicks.push(\'veil\')"></div>' +
      '</div></div>' +
      '<script>window.__clicks=[];window.__downs=0;window.addEventListener("click",(e)=>window.__clicks.push("capture:"+(e.target.id||e.target.tagName)),true);</script>' +
      '</body>';

    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(siblingOverlayHtml)}`);
    let snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    let src = [...snap.refs.values()].find((r) => r.name === 'Card');
    let drop = [...snap.refs.values()].find((r) => r.name === 'Drop');
    expect(src && drop).toBeTruthy();

    await expect(dragAndDrop(client!, sessionId, src!, drop!)).rejects.toThrow(/div#veil/);
    expect(await evaluateJs(client!, sessionId, 'window.__clicks')).toEqual([]);
    expect(await evaluateJs(client!, sessionId, 'window.__downs')).toBe(0);

    // 2. Covered target discovered only after mousePressed: mousedown on Card unveils an overlay over far drop zone.
    const postPressHtml =
      '<!doctype html><body style="margin:0" onclick="window.__clicks.push(\'body\')">' +
      '<div id="wrap" onclick="window.__clicks.push(\'wrap\')">' +
      '<button id="src" style="width:100px;height:40px" onclick="window.__clicks.push(\'src\')">Card</button>' +
      '<div style="height:1800px"></div>' +
      '<button id="drop" style="width:120px;height:60px" onclick="window.__clicks.push(\'drop\')">Drop</button>' +
      '<div id="late-veil" style="display:none;position:fixed;inset:0;z-index:999" onclick="window.__clicks.push(\'late-veil\')"></div>' +
      '</div>' +
      '<script>' +
      'window.__clicks=[];window.__pressed=false;window.__escaped=false;window.__lastButtons=-1;' +
      'window.addEventListener("click",(e)=>window.__clicks.push("capture:"+(e.target.id||e.target.tagName)),true);' +
      'window.addEventListener("auxclick",(e)=>window.__clicks.push("aux:"+(e.target.id||e.target.tagName)),true);' +
      'window.addEventListener("keydown",(e)=>{if(e.key==="Escape")window.__escaped=true;},true);' +
      'window.addEventListener("mousemove",(e)=>{window.__lastButtons=e.buttons;},true);' +
      'document.getElementById("src").addEventListener("mousedown",()=>{window.__pressed=true;document.getElementById("late-veil").style.display="block";});' +
      '</script></body>';

    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(postPressHtml)}`);
    snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    src = [...snap.refs.values()].find((r) => r.name === 'Card');
    drop = [...snap.refs.values()].find((r) => r.name === 'Drop');
    expect(src && drop).toBeTruthy();

    await expect(dragAndDrop(client!, sessionId, src!, drop!)).rejects.toThrow(/div#late-veil/);
    expect(await evaluateJs(client!, sessionId, 'window.__pressed')).toBe(true);
    expect(await evaluateJs(client!, sessionId, 'window.__escaped')).toBe(true);
    expect(await evaluateJs(client!, sessionId, 'window.__clicks')).toEqual([]);
    await client!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 }, sessionId);
    expect(await evaluateJs(client!, sessionId, 'window.__lastButtons')).toBe(0);
    await evaluateJs(client!, sessionId, 'document.getElementById("late-veil").remove()');
    await clickElement(client!, sessionId, src!);
    expect(await evaluateJs(client!, sessionId, 'window.__clicks')).toContain('src');
  });
});
