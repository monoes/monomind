import { resolve } from 'node:path';
import { pressKeyCombo, typeText } from './actions-keyboard.js';
import { clickPoint } from './actions-mouse.js';
import type { CdpClient } from './cdp.js';
import { resolveCheckClickTarget } from './check-target.js';
import { READ_CHECKED_STATE_FN } from './find.js';
import {
  captureSnapshot,
  getClickablePoint,
  getElementBox,
  getObjectIdForRef,
} from './snapshot.js';
import type { ClickOptions, ElementRef } from './types.js';

export async function clickElement(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  options: ClickOptions = {},
): Promise<void> {
  const point = await getClickablePoint(client, sessionId, ref, { force: options.force });

  if (point) {
    await clickPoint(client, sessionId, point.x, point.y, options);
    return;
  }

  // Fallback: use JS click via objectId for elements without a layout box
  const objectId = await getObjectIdForRef(client, sessionId, ref);
  if (objectId) {
    await client.send(
      'Runtime.callFunctionOn',
      {
        functionDeclaration:
          'function() { if (typeof this.click === "function") this.click(); else if (this.parentElement) this.parentElement.click(); }',
        objectId,
        returnByValue: true,
      },
      sessionId,
    );
    return;
  }

  throw new Error(`Cannot click ref @${ref.ref}: element not found in DOM`);
}

export async function fillElement(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  value: string,
  options: { force?: boolean } = {},
): Promise<void> {
  const point = await getClickablePoint(client, sessionId, ref, options);

  if (point) {
    // Click to focus
    await clickPoint(client, sessionId, point.x, point.y);
  }

  // Select all and replace
  const objectId = await getObjectIdForRef(client, sessionId, ref);
  if (objectId) {
    const fillSelectResult = await client.send<{
      result: unknown;
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>(
      'Runtime.callFunctionOn',
      {
        functionDeclaration: `function() {
        this.focus();
        if (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA') {
          this.select();
        } else if (this.isContentEditable) {
          const range = document.createRange();
          range.selectNodeContents(this);
          const sel = window.getSelection();
          if (sel) { sel.removeAllRanges(); sel.addRange(range); }
        }
      }`,
        objectId,
        returnByValue: true,
      },
      sessionId,
    );
    if (fillSelectResult.exceptionDetails) {
      throw new Error(
        `fillElement select-all failed: ${fillSelectResult.exceptionDetails.exception?.description ?? fillSelectResult.exceptionDetails.text}`,
      );
    }
  } else if (point) {
    // Fallback for elements without a resolvable objectId: keyboard select-all clears existing content
    const mod = process.platform === 'darwin' ? 4 : 2;
    await pressKeyCombo(client, sessionId, 'a', mod);
  }

  if (!objectId && !point) throw new Error(`Cannot fill ref @${ref.ref}: element not found in DOM`);

  // Type the value character by character for natural input
  await typeText(client, sessionId, value);
}

export async function selectOption(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  value: string,
): Promise<void> {
  const objectId = await getObjectIdForRef(client, sessionId, ref);
  if (!objectId) throw new Error(`Cannot select: ref @${ref.ref} not found in DOM`);

  const selectResult = await client.send<{
    result: unknown;
    exceptionDetails?: { text: string; exception?: { description?: string } };
  }>(
    'Runtime.callFunctionOn',
    {
      functionDeclaration: `function(value) {
      if (this.tagName !== 'SELECT') throw new Error('Not a select element');
      for (const opt of this.options) {
        if (opt.value === value || opt.textContent.trim() === value) {
          this.value = opt.value;
          this.dispatchEvent(new Event('change', { bubbles: true }));
          return;
        }
      }
      throw new Error('Option not found: ' + value);
    }`,
      objectId,
      arguments: [{ value }],
      returnByValue: true,
    },
    sessionId,
  );
  if (selectResult.exceptionDetails) {
    throw new Error(
      `selectOption failed: ${selectResult.exceptionDetails.exception?.description ?? selectResult.exceptionDetails.text}`,
    );
  }
}

export interface CheckElementResult {
  note: string;
}

interface CheckNodeSnapshot {
  connected: boolean;
  state?: boolean | 'mixed' | null;
  disabled?: boolean;
  url?: string;
  id?: string;
  tag?: string;
  type?: string;
  nameAttr?: string;
  valueAttr?: string;
}

const INSPECT_CHECK_NODE_FN = `function() {
  var readState = ${READ_CHECKED_STATE_FN};
  var el = this && this.nodeType === 1 ? this : (this && this.parentElement);
  if (!el || !el.isConnected) return { connected: false };
  var disabled = Boolean(el.disabled) ||
    (typeof el.matches === 'function' && el.matches(':disabled')) ||
    (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true');
  return {
    connected: true,
    state: readState.call(this),
    disabled: disabled,
    url: String(location.href),
    id: el.id || '',
    tag: (el.tagName || '').toLowerCase(),
    type: (el.type || '').toLowerCase(),
    nameAttr: (el.getAttribute && el.getAttribute('name')) || '',
    valueAttr: (el.getAttribute && el.getAttribute('value')) || '',
  };
}`;

async function inspectCheckNode(
  client: CdpClient,
  sessionId: string,
  objectId: string,
): Promise<CheckNodeSnapshot | null> {
  try {
    const res = await client.send<{
      result?: { value?: CheckNodeSnapshot };
      exceptionDetails?: { text: string };
    }>(
      'Runtime.callFunctionOn',
      { functionDeclaration: INSPECT_CHECK_NODE_FN, objectId, returnByValue: true },
      sessionId,
    );
    if (res.exceptionDetails) return null;
    return res.result?.value ?? null;
  } catch {
    return null;
  }
}

async function lookupReplacedCheckState(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  before: CheckNodeSnapshot,
): Promise<{ found: boolean; navigated?: boolean; state?: boolean | 'mixed' | null }> {
  try {
    const domRes = await client.send<{
      result?: {
        value?: { found: boolean; navigated?: boolean; state?: boolean | 'mixed' | null };
      };
      exceptionDetails?: { text: string };
    }>(
      'Runtime.evaluate',
      {
        expression: `(function(info) {
          var readState = ${READ_CHECKED_STATE_FN};
          if (!document || document.readyState === 'loading') return { found: false };
          if (info.url && String(location.href) !== info.url) return { found: false, navigated: true };
          var el = info.id ? document.getElementById(info.id) : null;
          if (!el && info.tag === 'input' && info.nameAttr) {
            var matches = Array.from(document.querySelectorAll('input')).filter(function(n) {
              return n.getAttribute('name') === info.nameAttr &&
                (!info.type || (n.type || '').toLowerCase() === info.type) &&
                (!info.valueAttr || (n.getAttribute('value') || '') === info.valueAttr);
            });
            if (matches.length === 1) el = matches[0];
          }
          if (!el) return { found: false };
          return { found: true, state: readState.call(el) };
        })(${JSON.stringify({
          url: before.url ?? '',
          id: before.id ?? '',
          tag: before.tag ?? '',
          type: before.type ?? '',
          nameAttr: before.nameAttr ?? '',
          valueAttr: before.valueAttr ?? '',
        })})`,
        returnByValue: true,
      },
      sessionId,
    );
    if (!domRes.exceptionDetails && domRes.result?.value) {
      if (domRes.result.value.navigated || domRes.result.value.found) {
        return domRes.result.value;
      }
    }
  } catch {
    /* navigation in progress */
  }

  if (ref.role && ref.role !== 'generic' && ref.name) {
    const snap = await captureSnapshot(client, sessionId, { interactiveOnly: true }).catch(
      () => null,
    );
    if (snap) {
      if (before.url && snap.url && snap.url !== before.url) {
        return { found: false, navigated: true };
      }
      const matches = [...snap.refs.values()].filter(
        (r) => r.role.toLowerCase() === ref.role.toLowerCase() && r.name === ref.name,
      );
      if (matches.length === 1) {
        const objId = await getObjectIdForRef(client, sessionId, matches[0]);
        if (objId) {
          const inspected = await inspectCheckNode(client, sessionId, objId);
          if (inspected?.connected) {
            if (before.url && inspected.url && inspected.url !== before.url) {
              return { found: false, navigated: true };
            }
            return { found: true, state: inspected.state };
          }
        }
      }
    }
  }
  return { found: false };
}

export async function checkElement(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  checked = true,
  options: { force?: boolean; pollTimeoutMs?: number } = {},
): Promise<CheckElementResult | undefined> {
  // Already in the wanted state: succeed before any scroll, hit test or disabled check.
  const knownId = await getObjectIdForRef(client, sessionId, ref);
  if (knownId) {
    const now = await inspectCheckNode(client, sessionId, knownId);
    if (now?.connected && now.state === checked) return undefined;
  }

  const { point, objectId } = await resolveCheckClickTarget(client, sessionId, ref, {
    force: options.force,
  });

  const before = await inspectCheckNode(client, sessionId, objectId);
  if (!before?.connected) {
    throw new Error(`Cannot check: ref @${ref.ref} not found in DOM`);
  }
  if (before.disabled) {
    throw new Error(
      `Failed to ${checked ? 'check' : 'uncheck'} @${ref.ref}: control is disabled; state did not change (remained ${String(before.state)})`,
    );
  }
  if (before.state === checked) return undefined;

  if (point) {
    await clickPoint(client, sessionId, point.x, point.y);
  } else {
    const checkResult = await client.send<{
      result: unknown;
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>(
      'Runtime.callFunctionOn',
      {
        functionDeclaration:
          'function() { if (typeof this.click === "function") this.click(); else if (this.parentElement) this.parentElement.click(); }',
        objectId,
        returnByValue: true,
      },
      sessionId,
    );
    if (checkResult.exceptionDetails) {
      throw new Error(
        `checkElement failed: ${checkResult.exceptionDetails.exception?.description ?? checkResult.exceptionDetails.text}`,
      );
    }
  }

  const pollMs = Math.max(0, options.pollTimeoutMs ?? 1000);
  const deadline = Date.now() + pollMs;
  let lastSameNode: CheckNodeSnapshot | null = null;

  while (true) {
    const current = await inspectCheckNode(client, sessionId, objectId);
    if (current?.connected) {
      if (current.state === checked) return undefined;
      lastSameNode = current;
      // A control already disabled before the click cannot toggle on its own; fail promptly.
      if (before.disabled) break;
    } else {
      lastSameNode = null;
      const lookedUp = await lookupReplacedCheckState(client, sessionId, ref, before);
      if (lookedUp.navigated) break;
      if (lookedUp.found && lookedUp.state === checked) return undefined;
    }

    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 40));
  }

  if (
    lastSameNode?.connected &&
    (!lastSameNode.disabled || before.disabled) &&
    lastSameNode.state !== null &&
    lastSameNode.state !== undefined &&
    lastSameNode.state !== checked
  ) {
    throw new Error(
      `Failed to ${checked ? 'check' : 'uncheck'} @${ref.ref}: state did not change (remained ${String(lastSameNode.state)})`,
    );
  }

  return { note: 'state could not be read' };
}

export async function focusElement(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  _options: { force?: boolean } = {},
): Promise<void> {
  const objectId = await getObjectIdForRef(client, sessionId, ref);
  if (objectId) {
    await client
      .send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId)
      .catch(() => undefined);
    await client.send(
      'Runtime.callFunctionOn',
      {
        functionDeclaration:
          'function() { if (typeof this.focus === "function") this.focus(); else if (this.parentElement) this.parentElement.focus(); }',
        objectId,
        returnByValue: true,
      },
      sessionId,
    );
    return;
  }
  const box = await getElementBox(client, sessionId, ref);
  if (box) {
    await clickPoint(client, sessionId, box.x, box.y);
  } else {
    throw new Error(`Cannot focus ref @${ref.ref}: element not found in DOM`);
  }
}

export async function typeIntoElement(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  text: string,
): Promise<void> {
  await focusElement(client, sessionId, ref);
  await typeText(client, sessionId, text);
}

export async function uploadFile(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  filePaths: string[],
): Promise<void> {
  if (!ref.backendDOMNodeId) throw new Error(`Cannot upload: ref @${ref.ref} has no DOM node`);

  await client.send(
    'DOM.setFileInputFiles',
    {
      files: filePaths.map((f) => resolve(f)),
      backendNodeId: ref.backendDOMNodeId,
    },
    sessionId,
  );
}
