import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  checkElement,
  clickElement,
  dragAndDrop,
  evaluateJs,
  fillElement,
  focusElement,
  hoverElement,
} from '../browser/actions.js';
import {
  closeBrowser,
  connectToTarget,
  findChrome,
  getCurrentTitle,
  launchBrowser,
  openUrl,
} from '../browser/browser.js';
import type { CdpClient } from '../browser/cdp.js';
import { isChecked, scrollIntoView } from '../browser/find.js';
import { captureSnapshot, getClickablePoint } from '../browser/snapshot.js';
import type { ElementRef } from '../browser/types.js';

function hasLocalChrome(): boolean {
  try {
    findChrome();
    return true;
  } catch {
    return false;
  }
}

function makeRef(id: number, ref = 'e1'): ElementRef {
  return { ref, role: 'button', name: 'Hit me', nodeId: id, backendDOMNodeId: id };
}

type CallRecord = { method: string; params: Record<string, unknown> };

function createMockClient(handler: (method: string, params: Record<string, unknown>) => unknown): {
  client: CdpClient;
  calls: CallRecord[];
} {
  const calls: CallRecord[] = [];
  const client = {
    send: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return handler(method, params);
    }),
  } as unknown as CdpClient;
  return { client, calls };
}

describe('scrollIntoView uses instant scrolling', () => {
  it('scrolls with behavior "instant" rather than "smooth"', async () => {
    const { client, calls } = createMockClient((method) => {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
      return { result: {} };
    });

    await scrollIntoView(client, 'S1', makeRef(10));
    const call = calls.find((c) => c.method === 'Runtime.callFunctionOn');
    expect(call).toBeDefined();
    expect(String(call?.params.functionDeclaration)).toContain('"instant"');
    expect(String(call?.params.functionDeclaration)).not.toContain('"smooth"');
  });
});

describe('getClickablePoint unit behavior', () => {
  it('scrolls via DOM.scrollIntoViewIfNeeded, clips to viewport, and hit-tests', async () => {
    const { client, calls } = createMockClient((method) => {
      if (method === 'DOM.scrollIntoViewIfNeeded') return {};
      if (method === 'DOM.getBoxModel') {
        // Element spans x: [700, 900], y: [100, 140] in an 800x600 viewport -> clipped x: [700, 800] -> center 750
        return {
          model: { content: [700, 100, 900, 100, 900, 140, 700, 140], width: 200, height: 40 },
        };
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: { width: 800, height: 600 } } };
      }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: { ok: true } } };
      return {};
    });

    const point = await getClickablePoint(client, 'S1', makeRef(11));
    expect(point).toEqual({ x: 750, y: 120 });
    expect(calls.some((c) => c.method === 'DOM.scrollIntoViewIfNeeded')).toBe(true);
    expect(calls.some((c) => c.method === 'Runtime.callFunctionOn')).toBe(true);
  });

  it('falls back to instant scrollIntoView when DOM.scrollIntoViewIfNeeded fails', async () => {
    const { client, calls } = createMockClient((method, params) => {
      if (method === 'DOM.scrollIntoViewIfNeeded') throw new Error('not supported');
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 20, 110, 20, 110, 60, 10, 60], width: 100, height: 40 } };
      }
      if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } };
      if (method === 'Runtime.callFunctionOn') {
        if (String(params.functionDeclaration).includes('scrollIntoView')) return { result: {} };
        return { result: { value: { ok: true } } };
      }
      return {};
    });

    const point = await getClickablePoint(client, 'S1', makeRef(12));
    expect(point).toEqual({ x: 60, y: 40 });
    const scrollCall = calls.find(
      (c) =>
        c.method === 'Runtime.callFunctionOn' &&
        String(c.params.functionDeclaration).includes('scrollIntoView'),
    );
    expect(scrollCall).toBeDefined();
    expect(String(scrollCall?.params.functionDeclaration)).toContain('instant');
  });

  it('throws naming covering tag, id, and class when covered, and skips hit test with force', async () => {
    const { client } = createMockClient((method) => {
      if (method === 'DOM.scrollIntoViewIfNeeded') return {};
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 20, 110, 20, 110, 60, 10, 60], width: 100, height: 40 } };
      }
      if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
      if (method === 'Runtime.callFunctionOn') {
        return {
          result: {
            value: {
              ok: false,
              blocker: 'div#modal-overlay.backdrop.fixed',
              tag: 'div',
              id: 'modal-overlay',
              className: 'backdrop fixed',
            },
          },
        };
      }
      return {};
    });

    await expect(getClickablePoint(client, 'S1', makeRef(13))).rejects.toThrow(
      /div#modal-overlay\.backdrop\.fixed/,
    );
    await expect(getClickablePoint(client, 'S1', makeRef(13), { force: true })).resolves.toEqual({
      x: 60,
      y: 40,
    });
  });

  it('rejects covered elements across click, fill, hover, drag, and check, while focus needs no hit test', async () => {
    const { client } = createMockClient((method) => {
      if (method === 'DOM.scrollIntoViewIfNeeded') return {};
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 20, 110, 20, 110, 60, 10, 60], width: 100, height: 40 } };
      }
      if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
      if (method === 'Runtime.callFunctionOn') {
        return { result: { value: { ok: false, blocker: 'div#cover.shield' } } };
      }
      return {};
    });

    const ref = makeRef(14);
    await expect(clickElement(client, 'S1', ref)).rejects.toThrow(/div#cover\.shield/);
    await expect(fillElement(client, 'S1', ref, 'hi')).rejects.toThrow(/div#cover\.shield/);
    await expect(hoverElement(client, 'S1', ref)).rejects.toThrow(/div#cover\.shield/);
    await expect(dragAndDrop(client, 'S1', ref, makeRef(15, 'e2'))).rejects.toThrow(
      /div#cover\.shield/,
    );
    await expect(checkElement(client, 'S1', ref, true)).rejects.toThrow(/div#cover\.shield/);
    await expect(focusElement(client, 'S1', ref)).resolves.toBeUndefined();
  });

  it('keeps JS-click fallback when element has no box', async () => {
    const { client, calls } = createMockClient((method) => {
      if (method === 'DOM.scrollIntoViewIfNeeded') return {};
      if (method === 'DOM.getBoxModel') throw new Error('Could not compute box model');
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-nobox' } };
      return { result: {} };
    });

    await clickElement(client, 'S1', makeRef(16));
    const jsClick = calls.find(
      (c) =>
        c.method === 'Runtime.callFunctionOn' &&
        String(c.params.functionDeclaration).includes('this.click()'),
    );
    expect(jsClick).toBeDefined();
  });
});

// reason: needs an installed Chrome; CI runs it where one is present.
describe.skipIf(!hasLocalChrome())('headless Chrome click hit-testing integration', () => {
  let port = 0;
  let client: CdpClient | null = null;
  let sessionId = '';
  let profileDir = '';

  beforeAll(async () => {
    profileDir = mkdtempSync(join(tmpdir(), 'monobrowse-hit-'));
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
    if (port) {
      await closeBrowser(client, port).catch(() => undefined);
    }
    client?.close();
    if (profileDir)
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('clicks an off-screen element and sets document.title to CLICKED', async () => {
    const html =
      '<!doctype html><title>INIT</title><div style="height:2400px">spacer</div><button id="go" onclick="document.title=\'CLICKED\'">Go</button>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const btn = [...snap.refs.values()].find((r) => r.role.toLowerCase() === 'button');
    expect(btn).toBeDefined();

    await clickElement(client!, sessionId, btn!);
    expect(await getCurrentTitle(client!, sessionId)).toBe('CLICKED');
  });

  it('scrollIntoView followed immediately by clickElement hits the off-screen button', async () => {
    const html =
      '<!doctype html><title>INIT</title><div style="height:2400px">spacer</div><button id="go2" onclick="document.title=\'CLICKED\'">Go</button>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const btn = [...snap.refs.values()].find((r) => r.role.toLowerCase() === 'button');
    expect(btn).toBeDefined();

    await scrollIntoView(client!, sessionId, btn!);
    await clickElement(client!, sessionId, btn!);
    expect(await getCurrentTitle(client!, sessionId)).toBe('CLICKED');
  });

  it('fails naming the overlay when covered, and allows --force', async () => {
    const html =
      '<!doctype html><title>INIT</title><button id="target" onclick="document.title=\'CLICKED\'">Target</button><div id="overlay" class="modal-mask active" style="position:fixed;inset:0;z-index:999;background:rgba(0,0,0,0.5)"></div>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const btn = [...snap.refs.values()].find((r) => r.role.toLowerCase() === 'button');
    expect(btn).toBeDefined();

    await expect(clickElement(client!, sessionId, btn!)).rejects.toThrow(
      /div#overlay\.modal-mask\.active/,
    );
    expect(await getCurrentTitle(client!, sessionId)).toBe('INIT');

    // --force skips the hit test without throwing
    await expect(clickElement(client!, sessionId, btn!, { force: true })).resolves.toBeUndefined();
  });

  it('allows clicking a button with a child span, ancestor label, or inside a shadow root', async () => {
    const html =
      '<!doctype html><title>INIT</title><button onclick="document.title=\'SPAN_OK\'"><span style="display:inline-block;padding:10px">Inner</span></button><label style="display:inline-block;padding:10px"><input type="checkbox" id="cb"> Agree</label><div id="host"></div><script>const sr=document.getElementById("host").attachShadow({mode:"open"});const b=document.createElement("button");b.textContent="ShadowBtn";b.onclick=()=>{document.title="SHADOW_OK"};sr.appendChild(b);</script>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const btn = [...snap.refs.values()].find((r) => r.name === 'Inner');
    const shadowBtn = [...snap.refs.values()].find((r) => r.name === 'ShadowBtn');
    const cb = [...snap.refs.values()].find((r) => r.role.toLowerCase() === 'checkbox');
    expect(btn).toBeDefined();
    expect(shadowBtn).toBeDefined();
    expect(cb).toBeDefined();

    await clickElement(client!, sessionId, btn!);
    expect(await getCurrentTitle(client!, sessionId)).toBe('SPAN_OK');
    await clickElement(client!, sessionId, shadowBtn!);
    expect(await getCurrentTitle(client!, sessionId)).toBe('SHADOW_OK');
    await expect(checkElement(client!, sessionId, cb!, true)).resolves.toBeUndefined();
  });

  it('clicks a StaticText ref inside a button, clickable div, or clickable ancestor', async () => {
    const html =
      '<!doctype html><title>INIT</title>' +
      '<button onclick="document.title=\'BTN_TEXT\'">Buy</button>' +
      '<div id="cdiv">Tap</div>' +
      '<button onclick="document.title=\'ANC_TEXT\'"><span style="pointer-events:none">GoNow</span></button>' +
      '<script>document.getElementById("cdiv").addEventListener("click",()=>{document.title="DIV_TEXT"});</script>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId);
    const buyText = [...snap.refs.values()].find(
      (r) => r.role === 'StaticText' && r.name === 'Buy',
    );
    const tapText = [...snap.refs.values()].find(
      (r) => r.role === 'StaticText' && r.name === 'Tap',
    );
    const ancText = [...snap.refs.values()].find(
      (r) => r.role === 'StaticText' && r.name === 'GoNow',
    );
    expect(buyText).toBeDefined();
    expect(tapText).toBeDefined();
    expect(ancText).toBeDefined();

    await clickElement(client!, sessionId, buyText!);
    expect(await getCurrentTitle(client!, sessionId)).toBe('BTN_TEXT');

    await clickElement(client!, sessionId, tapText!);
    expect(await getCurrentTitle(client!, sessionId)).toBe('DIV_TEXT');

    await clickElement(client!, sessionId, ancText!);
    expect(await getCurrentTitle(client!, sessionId)).toBe('ANC_TEXT');
  });

  it('clicks a shadow button with slotted light-DOM children and the other way round', async () => {
    const html =
      '<!doctype html><title>INIT</title>' +
      '<div id="host1"><span style="display:inline-block;padding:8px">Save</span></div>' +
      '<div id="host2"><span role="button" style="display:inline-block;padding:8px;pointer-events:none">Apply</span></div>' +
      '<script>' +
      'const sr1=document.getElementById("host1").attachShadow({mode:"open"});' +
      'const b1=document.createElement("button");b1.innerHTML="<slot></slot>";' +
      'b1.onclick=()=>{document.title="SLOTTED_OK"};sr1.appendChild(b1);' +
      'const sr2=document.getElementById("host2").attachShadow({mode:"open"});' +
      'const b2=document.createElement("button");b2.innerHTML="<slot></slot>";' +
      'b2.onclick=()=>{document.title="REVERSE_SLOT_OK"};sr2.appendChild(b2);' +
      '</script>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId);
    const saveBtn = [...snap.refs.values()].find((r) => r.role === 'button' && r.name === 'Save');
    const applyChild = [...snap.refs.values()].filter(
      (r) => r.role === 'button' && r.name === 'Apply',
    );
    expect(saveBtn).toBeDefined();
    expect(applyChild.length).toBeGreaterThanOrEqual(2);

    await clickElement(client!, sessionId, saveBtn!);
    expect(await getCurrentTitle(client!, sessionId)).toBe('SLOTTED_OK');

    // Click the slotted light-DOM child ref whose hit lands on the shadow host's button
    const slottedRef = applyChild[applyChild.length - 1];
    await clickElement(client!, sessionId, slottedRef);
    expect(await getCurrentTitle(client!, sessionId)).toBe('REVERSE_SLOT_OK');
  });

  it('fails when an overlay inside the same shadow root covers a shadow button', async () => {
    const html =
      '<!doctype html><title>INIT</title><div id="host"></div><script>' +
      'const sr=document.getElementById("host").attachShadow({mode:"open"});' +
      'const b=document.createElement("button");b.textContent="Act";' +
      'b.onclick=()=>{document.title="SHADOW_HIT"};sr.appendChild(b);' +
      'const ov=document.createElement("div");ov.id="shadow-mask";ov.className="cover";' +
      'ov.style.cssText="position:fixed;inset:0;z-index:99;background:rgba(0,0,0,0.4)";' +
      'sr.appendChild(ov);' +
      '</script>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const btn = [...snap.refs.values()].find((r) => r.name === 'Act');
    expect(btn).toBeDefined();

    await expect(clickElement(client!, sessionId, btn!)).rejects.toThrow(/div#shadow-mask\.cover/);
    expect(await getCurrentTitle(client!, sessionId)).toBe('INIT');
  });

  it('supports role=checkbox with aria-checked in check/uncheck and fails when state does not change', async () => {
    const html =
      '<!doctype html><title>INIT</title>' +
      '<div id="aria-cb" role="checkbox" aria-checked="true" tabindex="0" style="width:24px;height:24px" ' +
      "onclick=\"this.setAttribute('aria-checked', this.getAttribute('aria-checked')==='true'?'false':'true')\">Notify</div>" +
      '<div id="stuck-cb" role="checkbox" aria-checked="true" tabindex="0" style="width:24px;height:24px">Stuck</div>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const notifyCb = [...snap.refs.values()].find((r) => r.name === 'Notify');
    const stuckCb = [...snap.refs.values()].find((r) => r.name === 'Stuck');
    expect(notifyCb).toBeDefined();
    expect(stuckCb).toBeDefined();

    expect(await isChecked(client!, sessionId, notifyCb!)).toBe(true);
    await checkElement(client!, sessionId, notifyCb!, false);
    expect(await isChecked(client!, sessionId, notifyCb!)).toBe(false);
    await checkElement(client!, sessionId, notifyCb!, true);
    expect(await isChecked(client!, sessionId, notifyCb!)).toBe(true);

    await expect(checkElement(client!, sessionId, stuckCb!, false)).rejects.toThrow(
      /did not change|remained/i,
    );
  });

  it('fails check and uncheck when a native checkbox is disabled', async () => {
    const html =
      '<!doctype html><title>INIT</title>' +
      '<label><input type="checkbox" id="dis-off" disabled> DisabledOff</label>' +
      '<label><input type="checkbox" id="dis-on" checked disabled> DisabledOn</label>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const disOff = [...snap.refs.values()].find((r) => r.name === 'DisabledOff');
    const disOn = [...snap.refs.values()].find((r) => r.name === 'DisabledOn');
    expect(disOff).toBeDefined();
    expect(disOn).toBeDefined();

    await expect(checkElement(client!, sessionId, disOff!, true)).rejects.toThrow(
      /did not change|remained/i,
    );
    expect(await isChecked(client!, sessionId, disOff!)).toBe(false);

    await expect(checkElement(client!, sessionId, disOn!, false)).rejects.toThrow(
      /did not change|remained/i,
    );
    expect(await isChecked(client!, sessionId, disOn!)).toBe(true);
  });

  it('focuses an off-screen skip link or covered input without a hit test', async () => {
    const html =
      '<!doctype html><title>INIT</title>' +
      '<a id="skip" href="#main" style="position:absolute;left:-9999px;top:0" onfocus="document.title=\'SKIP_OK\'">Skip to main</a>' +
      '<input id="cov" aria-label="CoveredInput" onfocus="document.title=\'COV_OK\'">' +
      '<div style="position:fixed;inset:0;z-index:99"></div>';
    await openUrl(client!, sessionId, `data:text/html,${encodeURIComponent(html)}`);
    const snap = await captureSnapshot(client!, sessionId, { interactiveOnly: true });
    const skipLink = [...snap.refs.values()].find((r) => r.name === 'Skip to main');
    const covInput = [...snap.refs.values()].find((r) => r.name === 'CoveredInput');
    expect(skipLink).toBeDefined();
    expect(covInput).toBeDefined();

    await focusElement(client!, sessionId, skipLink!);
    expect(await evaluateJs(client!, sessionId, 'document.activeElement?.id')).toBe('skip');
    expect(await getCurrentTitle(client!, sessionId)).toBe('SKIP_OK');

    await focusElement(client!, sessionId, covInput!);
    expect(await evaluateJs(client!, sessionId, 'document.activeElement?.id')).toBe('cov');
    expect(await getCurrentTitle(client!, sessionId)).toBe('COV_OK');
  });
});
