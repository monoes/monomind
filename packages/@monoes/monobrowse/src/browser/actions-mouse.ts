import { pressKey } from './actions-keyboard.js';
import type { CdpClient } from './cdp.js';
import { getClickablePoint, getElementBox, scrollRefIntoView } from './snapshot.js';
import type { ClickOptions, ElementRef } from './types.js';

export async function clickPoint(
  client: CdpClient,
  sessionId: string,
  x: number,
  y: number,
  options: ClickOptions = {},
): Promise<void> {
  const button = options.button ?? 'left';
  // Cap clickCount to prevent unbounded loop DoS
  const clickCount = Math.min(Math.max(1, Math.floor(options.clickCount ?? 1)), 100);
  const modifiers = options.modifiers ?? 0;

  const shared = { x, y, button, modifiers };
  const buttonsMask = button === 'right' ? 2 : button === 'middle' ? 4 : 1;

  for (let i = 0; i < clickCount; i++) {
    const count = i + 1;
    await client.send(
      'Input.dispatchMouseEvent',
      { ...shared, type: 'mousePressed', buttons: buttonsMask, clickCount: count },
      sessionId,
    );
    await client.send(
      'Input.dispatchMouseEvent',
      {
        ...shared,
        type: 'mouseReleased',
        buttons: i < clickCount - 1 ? buttonsMask : 0,
        clickCount: count,
      },
      sessionId,
    );
  }
}

export async function scrollElement(
  client: CdpClient,
  sessionId: string,
  direction: 'up' | 'down' | 'left' | 'right',
  amount = 300,
  ref?: ElementRef,
): Promise<void> {
  // Cap scroll amount to prevent extreme delta values
  amount = Math.min(Math.max(1, Math.floor(amount)), 100_000);
  let x = 0;
  let y = 0;
  let deltaX = 0;
  let deltaY = 0;

  if (ref) {
    const box = await getElementBox(client, sessionId, ref);
    if (!box) throw new Error(`Cannot scroll: ref @${ref.ref} not found in DOM`);
    x = box.x;
    y = box.y;
  } else {
    // Center of viewport
    const vp = await client.send<{ result: { value: string } }>(
      'Runtime.evaluate',
      {
        expression: 'JSON.stringify({w: window.innerWidth, h: window.innerHeight})',
        returnByValue: true,
      },
      sessionId,
    );
    const dims = JSON.parse(vp.result?.value ?? '{"w":1280,"h":720}');
    x = dims.w / 2;
    y = dims.h / 2;
  }

  switch (direction) {
    case 'down':
      deltaY = amount;
      break;
    case 'up':
      deltaY = -amount;
      break;
    case 'right':
      deltaX = amount;
      break;
    case 'left':
      deltaX = -amount;
      break;
  }

  await client.send(
    'Input.dispatchMouseEvent',
    {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    },
    sessionId,
  );
}

export async function hoverElement(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  options: { force?: boolean } = {},
): Promise<void> {
  const point = await getClickablePoint(client, sessionId, ref, options);
  if (!point) throw new Error(`Cannot hover ref @${ref.ref}: element not found in DOM`);

  await client.send(
    'Input.dispatchMouseEvent',
    {
      type: 'mouseMoved',
      x: point.x,
      y: point.y,
    },
    sessionId,
  );
}

export async function mouseMove(
  client: CdpClient,
  sessionId: string,
  x: number,
  y: number,
): Promise<void> {
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId);
}

export async function mouseDown(
  client: CdpClient,
  sessionId: string,
  x: number,
  y: number,
  button: 'left' | 'right' | 'middle' = 'left',
): Promise<void> {
  const buttonsMask = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
  await client.send(
    'Input.dispatchMouseEvent',
    { type: 'mousePressed', x, y, button, buttons: buttonsMask, clickCount: 1 },
    sessionId,
  );
}

export async function mouseUp(
  client: CdpClient,
  sessionId: string,
  x: number,
  y: number,
  button: 'left' | 'right' | 'middle' = 'left',
): Promise<void> {
  await client.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 },
    sessionId,
  );
}

export async function mouseWheel(
  client: CdpClient,
  sessionId: string,
  x: number,
  y: number,
  deltaY: number,
  deltaX = 0,
): Promise<void> {
  await client.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseWheel', x, y, deltaX, deltaY },
    sessionId,
  );
}

async function dispatchDragMoveAndRelease(
  client: CdpClient,
  sessionId: string,
  from: { x: number; y: number },
  to: { x: number; y: number },
): Promise<void> {
  const steps = 10;
  for (let i = 1; i <= steps; i++) {
    const x = from.x + (to.x - from.x) * (i / steps);
    const y = from.y + (to.y - from.y) * (i / steps);
    await client.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', x, y, button: 'left', buttons: 1 },
      sessionId,
    );
  }
  await client.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 },
    sessionId,
  );
}

async function cancelPressedDrag(client: CdpClient, sessionId: string): Promise<void> {
  const offscreen = { x: -100, y: -100 };
  await client
    .send(
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', ...offscreen, button: 'left', buttons: 1 },
      sessionId,
    )
    .catch(() => undefined);
  await pressKey(client, sessionId, 'Escape').catch(() => undefined);
  await client.send('Input.cancelDragging', {}, sessionId).catch(() => undefined);
  await client
    .send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', ...offscreen, button: 'none', buttons: 0, clickCount: 0 },
      sessionId,
    )
    .catch(() => undefined);
  await client
    .send(
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', ...offscreen, button: 'none', buttons: 0 },
      sessionId,
    )
    .catch(() => undefined);
}

async function flushPendingScrollEvents(client: CdpClient, sessionId: string): Promise<void> {
  // scrollIntoView updates scroll offsets synchronously, but browsers dispatch
  // the corresponding scroll event asynchronously at the next rendering frame.
  // Flush pending frames before mousePressed so a pre-press scroll cannot be
  // delivered after mousedown as if the page scrolled during the drag.
  await client
    .send(
      'Runtime.evaluate',
      {
        expression:
          'new Promise((resolve) => { const timer = setTimeout(resolve, 100); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); })); })',
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    )
    .catch(() => undefined);
}

export async function dragAndDrop(
  client: CdpClient,
  sessionId: string,
  src: ElementRef,
  tgt: ElementRef,
  options: { force?: boolean } = {},
): Promise<void> {
  if (!src.backendDOMNodeId || !tgt.backendDOMNodeId) {
    throw new Error('Cannot drag: one or both elements not found in DOM');
  }

  // Scroll both ends minimally first so both fit in view together when possible.
  await scrollRefIntoView(client, sessionId, src, 'nearest');
  await scrollRefIntoView(client, sessionId, tgt, 'nearest');

  let srcBox: { x: number; y: number } | null = null;
  let tgtBox: { x: number; y: number } | null = null;
  let srcOffscreen = false;
  try {
    srcBox = await getClickablePoint(client, sessionId, src, {
      force: options.force,
      scroll: false,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('outside the viewport')) {
      // Re-check source with rescroll allowed; if covered, fail before pressing.
      srcBox = await getClickablePoint(client, sessionId, src, { force: options.force });
    } else {
      srcOffscreen = true;
    }
  }

  // Target was just scrolled into view: verify it is clickable (rescrolling once if needed)
  // before pressing source, so covered targets fail without ever pressing source.
  try {
    tgtBox = await getClickablePoint(client, sessionId, tgt, {
      force: options.force,
      scroll: false,
    });
  } catch {
    tgtBox = await getClickablePoint(client, sessionId, tgt, { force: options.force });
    srcBox = null;
  }
  if (!tgtBox) {
    throw new Error('Cannot drag: one or both elements not found in DOM');
  }

  if (srcOffscreen || !srcBox) {
    srcBox = await getClickablePoint(client, sessionId, src, options);
    if (!srcBox) {
      throw new Error('Cannot drag: one or both elements not found in DOM');
    }
    tgtBox = await getClickablePoint(client, sessionId, tgt, {
      force: options.force,
      scroll: false,
    }).catch(() => null);
  }

  await flushPendingScrollEvents(client, sessionId);

  await client.send(
    'Input.dispatchMouseEvent',
    { type: 'mousePressed', x: srcBox.x, y: srcBox.y, button: 'left', buttons: 1, clickCount: 1 },
    sessionId,
  );
  await client.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseMoved', x: srcBox.x, y: srcBox.y, button: 'left', buttons: 1 },
    sessionId,
  );

  try {
    if (!tgtBox) {
      tgtBox = await getClickablePoint(client, sessionId, tgt, options);
    }
    if (!tgtBox) throw new Error('Cannot drag: one or both elements not found in DOM');
    await dispatchDragMoveAndRelease(client, sessionId, srcBox, tgtBox);
  } catch (err) {
    await cancelPressedDrag(client, sessionId);
    throw err;
  }
}
