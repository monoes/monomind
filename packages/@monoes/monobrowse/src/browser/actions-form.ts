import { resolve } from 'node:path';
import { pressKeyCombo, typeText } from './actions-keyboard.js';
import { clickPoint } from './actions-mouse.js';
import type { CdpClient } from './cdp.js';
import { READ_CHECKED_STATE_FN } from './find.js';
import { getClickablePoint, getElementBox, getObjectIdForRef } from './snapshot.js';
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

async function readCheckedState(
  client: CdpClient,
  sessionId: string,
  objectId: string,
): Promise<boolean | 'mixed' | null> {
  const stateResult = await client.send<{
    result?: { value?: boolean | 'mixed' | null };
    exceptionDetails?: { text: string; exception?: { description?: string } };
  }>(
    'Runtime.callFunctionOn',
    {
      functionDeclaration: READ_CHECKED_STATE_FN,
      objectId,
      returnByValue: true,
    },
    sessionId,
  );
  if (stateResult.exceptionDetails) {
    throw new Error(
      `checkElement failed: ${stateResult.exceptionDetails.exception?.description ?? stateResult.exceptionDetails.text}`,
    );
  }
  return stateResult.result?.value ?? null;
}

export async function checkElement(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  checked = true,
  options: { force?: boolean } = {},
): Promise<void> {
  const point = await getClickablePoint(client, sessionId, ref, options);
  const objectId = await getObjectIdForRef(client, sessionId, ref);
  if (!objectId) throw new Error(`Cannot check: ref @${ref.ref} not found in DOM`);

  const beforeState = await readCheckedState(client, sessionId, objectId);
  if (beforeState === checked) return;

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

  const afterObjId = (await getObjectIdForRef(client, sessionId, ref)) ?? objectId;
  const afterState = await readCheckedState(client, sessionId, afterObjId);
  if (afterState !== checked) {
    throw new Error(
      `Failed to ${checked ? 'check' : 'uncheck'} @${ref.ref}: state did not change (remained ${String(afterState ?? false)})`,
    );
  }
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
