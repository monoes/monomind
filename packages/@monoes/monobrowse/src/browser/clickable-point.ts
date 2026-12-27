import type { CdpClient } from './cdp.js';
import { getElementBox, getObjectIdForRef } from './snapshot.js';
import type { ElementRef } from './types.js';

const HIT_TEST_FN = `function(x, y, isTextRole) {
  var CLICKABLE_TAGS = new Set(['BUTTON', 'A', 'SUMMARY', 'LABEL', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION']);
  var CLICKABLE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'combobox', 'listbox']);
  function composedParent(node) {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    var p = node.parentNode;
    if (!p) return null;
    return p.nodeType === 11 ? (p.host || null) : (p.nodeType === 1 ? p : null);
  }
  function composedContains(ancestor, node) {
    for (var cur = node; cur; cur = composedParent(cur)) if (cur === ancestor) return true;
    return false;
  }
  function crossesSlotTo(descendant, ancestor) {
    var sawSlot = false;
    for (var cur = descendant; cur; cur = composedParent(cur)) {
      if (cur.tagName === 'SLOT') sawSlot = true;
      if (cur === ancestor) return sawSlot;
    }
    return false;
  }
  function isClickableElement(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (CLICKABLE_TAGS.has(el.tagName)) return true;
    var role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase().trim();
    if (role && CLICKABLE_ROLES.has(role)) return true;
    if (typeof el.onclick === 'function' || (el.hasAttribute && (el.hasAttribute('onclick') || el.hasAttribute('onmousedown') || el.hasAttribute('onpointerdown')))) return true;
    if (el.hasAttribute && el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') return true;
    return window.getComputedStyle(el).cursor === 'pointer';
  }
  var rawTarget = this;
  var isTextRef = Boolean(isTextRole) || Boolean(rawTarget && rawTarget.nodeType !== 1);
  var target = rawTarget && rawTarget.nodeType === 1 ? rawTarget : composedParent(rawTarget);
  while (target && target.tagName === 'SLOT' && window.getComputedStyle(target).display === 'contents') {
    target = composedParent(target);
  }
  if (!target) return { ok: false, reason: 'target element detached' };
  var knownRoots = new Map();
  for (var n = rawTarget; n; ) {
    var r = typeof n.getRootNode === 'function' ? n.getRootNode() : null;
    if (r && r.nodeType === 11 && r.host) { knownRoots.set(r.host, r); n = r.host; } else break;
  }
  function deepElementFromPoint(px, py) {
    var hit = document.elementFromPoint(px, py);
    var seen = new Set();
    while (hit && !seen.has(hit)) {
      seen.add(hit);
      var sr = hit.shadowRoot || knownRoots.get(hit);
      if (!sr || typeof sr.elementFromPoint !== 'function') break;
      var inner = sr.elementFromPoint(px, py);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }
  var blocker = deepElementFromPoint(x, y);
  if (!blocker) return { ok: false, reason: 'no element at (' + Math.round(x) + ', ' + Math.round(y) + ')' };
  if (composedContains(target, blocker) || crossesSlotTo(target, blocker)) return { ok: true };
  if (isTextRef && composedContains(blocker, target) && isClickableElement(blocker)) return { ok: true };
  var label = typeof blocker.closest === 'function' ? blocker.closest('label') : null;
  if (label && (composedContains(label, target) || label.control === target)) return { ok: true };
  var tag = (blocker.tagName || 'unknown').toLowerCase();
  var id = blocker.id ? '#' + blocker.id : '';
  var rawCls = typeof blocker.className === 'string' ? blocker.className.trim() : (blocker.classList ? Array.from(blocker.classList).join(' ') : '');
  var cls = rawCls ? '.' + rawCls.split(/\\s+/).join('.') : '';
  return { ok: false, blocker: tag + id + cls, tag: tag, id: blocker.id || '', className: rawCls };
}`;

export async function scrollRefIntoView(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  mode: 'if-needed' | 'nearest' | 'center' = 'if-needed',
): Promise<void> {
  if (!ref.backendDOMNodeId) return;

  if (mode === 'if-needed') {
    try {
      await client.send(
        'DOM.scrollIntoViewIfNeeded',
        { backendNodeId: ref.backendDOMNodeId },
        sessionId,
      );
      return;
    } catch {
      mode = 'center';
    }
  }

  const scrollObjId = await getObjectIdForRef(client, sessionId, ref).catch(() => null);
  if (scrollObjId) {
    await client
      .send(
        'Runtime.callFunctionOn',
        {
          functionDeclaration:
            'function(b) { var el = this && this.nodeType === 1 ? this : (this && (this.assignedSlot || this.parentElement || (this.parentNode && this.parentNode.host))); if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ behavior: "instant", block: b, inline: b }); }',
          objectId: scrollObjId,
          arguments: [{ value: mode }],
          returnByValue: true,
        },
        sessionId,
      )
      .catch(() => undefined);
    return;
  }

  await client
    .send('DOM.scrollIntoViewIfNeeded', { backendNodeId: ref.backendDOMNodeId }, sessionId)
    .catch(() => undefined);
}

/**
 * Scroll `ref` into view, re-read its box model, clip to the current viewport,
 * and verify with `elementFromPoint` along the composed tree that a pointer
 * event at that point will reach `ref`.
 */
export async function getClickablePoint(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  options: { force?: boolean; scroll?: boolean } = {},
): Promise<{ x: number; y: number } | null> {
  if (!ref.backendDOMNodeId) return null;

  if (options.scroll !== false) {
    await scrollRefIntoView(client, sessionId, ref, 'if-needed');
  }

  const box = await getElementBox(client, sessionId, ref);
  if (!box || box.width <= 0 || box.height <= 0) return null;

  let x = box.x;
  let y = box.y;

  const vpRes = await client
    .send<{ result?: { value?: { width?: number; height?: number } } }>(
      'Runtime.evaluate',
      {
        expression: '({ width: window.innerWidth, height: window.innerHeight })',
        returnByValue: true,
      },
      sessionId,
    )
    .catch(() => null);

  const vpW = vpRes?.result?.value?.width;
  const vpH = vpRes?.result?.value?.height;
  if (typeof vpW === 'number' && vpW > 0 && typeof vpH === 'number' && vpH > 0) {
    const left = box.x - box.width / 2;
    const right = box.x + box.width / 2;
    const top = box.y - box.height / 2;
    const bottom = box.y + box.height / 2;
    const cLeft = Math.max(0, left);
    const cRight = Math.min(vpW, right);
    const cTop = Math.max(0, top);
    const cBottom = Math.min(vpH, bottom);

    if (cRight <= cLeft || cBottom <= cTop) {
      if (!options.force) {
        throw new Error(
          `Element @${ref.ref} is outside the viewport after scrolling (${Math.round(left)},${Math.round(top)} in ${vpW}x${vpH}) — use --force to skip hit test`,
        );
      }
    } else {
      x = (cLeft + cRight) / 2;
      y = (cTop + cBottom) / 2;
    }
  }

  if (options.force) return { x, y };

  const objectId = await getObjectIdForRef(client, sessionId, ref).catch(() => null);
  if (!objectId) return { x, y };

  const hitRes = await client.send<{
    result?: { value?: { ok: boolean; blocker?: string; reason?: string } };
  }>(
    'Runtime.callFunctionOn',
    {
      functionDeclaration: HIT_TEST_FN,
      objectId,
      arguments: [{ value: x }, { value: y }, { value: ref.role === 'StaticText' }],
      returnByValue: true,
    },
    sessionId,
  );

  const hit = hitRes.result?.value;
  if (hit && !hit.ok) {
    if (hit.blocker) {
      throw new Error(
        `Element @${ref.ref} is covered by ${hit.blocker} at (${Math.round(x)}, ${Math.round(y)}) — use --force to skip hit test`,
      );
    }
    throw new Error(
      `Element @${ref.ref} is not clickable at (${Math.round(x)}, ${Math.round(y)}): ${hit.reason ?? 'hit test failed'}`,
    );
  }

  return { x, y };
}
