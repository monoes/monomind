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
  function isInteractiveInLabel(el) {
    if (!el || el.nodeType !== 1 || el.tagName === 'LABEL') return false;
    if (el.tagName === 'A') {
      if (el.hasAttribute('href')) return true;
    } else if (CLICKABLE_TAGS.has(el.tagName)) {
      return true;
    }
    var role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase().trim();
    if (role && CLICKABLE_ROLES.has(role)) return true;
    if (typeof el.onclick === 'function' || (el.hasAttribute && (el.hasAttribute('onclick') || el.hasAttribute('onmousedown') || el.hasAttribute('onpointerdown')))) return true;
    if (el.hasAttribute && el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') return true;
    return false;
  }
  function hasOtherInteractiveBefore(node, stopAt, allowed) {
    for (var cur = node; cur && cur !== stopAt; cur = composedParent(cur)) {
      if (cur !== allowed && isInteractiveInLabel(cur)) return true;
    }
    return false;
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
  if (
    label &&
    !hasOtherInteractiveBefore(blocker, label, target) &&
    (label.control === target ||
      (isTextRef &&
        composedContains(label, target) &&
        !hasOtherInteractiveBefore(target, label, label.control)))
  ) {
    return { ok: true };
  }
  var tag = (blocker.tagName || 'unknown').toLowerCase();
  var id = blocker.id ? '#' + blocker.id : '';
  var rawCls = typeof blocker.className === 'string' ? blocker.className.trim() : (blocker.classList ? Array.from(blocker.classList).join(' ') : '');
  var cls = rawCls ? '.' + rawCls.split(/\\s+/).join('.') : '';
  return { ok: false, blocker: tag + id + cls, tag: tag, id: blocker.id || '', className: rawCls };
}`;

interface BoxBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
  centerX: number;
  centerY: number;
}

function quadToBounds(q: number[]): BoxBounds | null {
  if (!Array.isArray(q) || q.length < 8) return null;
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  if (!xs.every(Number.isFinite) || !ys.every(Number.isFinite)) return null;
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...ys);
  const bottom = Math.max(...ys);
  if (right - left <= 0 || bottom - top <= 0) return null;
  return {
    left,
    right,
    top,
    bottom,
    centerX: (q[0] + q[2] + q[4] + q[6]) / 4,
    centerY: (q[1] + q[3] + q[5] + q[7]) / 4,
  };
}

async function getElementBoxes(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
): Promise<BoxBounds[] | null> {
  if (!ref.backendDOMNodeId) return null;

  const quadsRes = await client
    .send<{ quads?: number[][] }>(
      'DOM.getContentQuads',
      { backendNodeId: ref.backendDOMNodeId },
      sessionId,
    )
    .catch(() => null);

  if (Array.isArray(quadsRes?.quads)) {
    const parsed = quadsRes.quads.map(quadToBounds).filter((b): b is BoxBounds => b !== null);
    if (parsed.length > 0) return parsed;

    const objId = await getObjectIdForRef(client, sessionId, ref);
    if (objId) {
      const rectsRes = await client
        .send<{ result?: { value?: number[][] } }>(
          'Runtime.callFunctionOn',
          {
            functionDeclaration: `function() {
              var rects = [];
              if (this && typeof this.getClientRects === 'function') {
                rects = Array.from(this.getClientRects());
              } else if (this && this.nodeType === 3 && document.createRange) {
                var range = document.createRange();
                range.selectNodeContents(this);
                rects = Array.from(range.getClientRects());
              }
              return rects.map(function(r) {
                return [r.left, r.top, r.right, r.top, r.right, r.bottom, r.left, r.bottom];
              });
            }`,
            objectId: objId,
            returnByValue: true,
          },
          sessionId,
        )
        .catch(() => null);
      const fromRects = (rectsRes?.result?.value ?? [])
        .map(quadToBounds)
        .filter((b): b is BoxBounds => b !== null);
      if (fromRects.length > 0) return fromRects;
    }
  }

  const box = await getElementBox(client, sessionId, ref);
  if (!box || box.width <= 0 || box.height <= 0) return null;
  return [
    {
      left: box.x - box.width / 2,
      right: box.x + box.width / 2,
      top: box.y - box.height / 2,
      bottom: box.y + box.height / 2,
      centerX: box.x,
      centerY: box.y,
    },
  ];
}

function clipBoxesToViewport(
  boxes: BoxBounds[],
  vpW: number | undefined,
  vpH: number | undefined,
): Array<{ x: number; y: number }> {
  if (typeof vpW !== 'number' || vpW <= 0 || typeof vpH !== 'number' || vpH <= 0) {
    return boxes.map((b) => ({ x: b.centerX, y: b.centerY }));
  }
  const pts: Array<{ x: number; y: number }> = [];
  for (const b of boxes) {
    const cLeft = Math.max(0, b.left);
    const cRight = Math.min(vpW, b.right);
    const cTop = Math.max(0, b.top);
    const cBottom = Math.min(vpH, b.bottom);
    if (cRight <= cLeft || cBottom <= cTop) continue;
    if (b.left >= 0 && b.right <= vpW && b.top >= 0 && b.bottom <= vpH) {
      pts.push({ x: b.centerX, y: b.centerY });
    } else {
      pts.push({ x: (cLeft + cRight) / 2, y: (cTop + cBottom) / 2 });
    }
  }
  return pts;
}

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

interface HitProbeFailure {
  point: { x: number; y: number };
  blocker?: string;
  reason?: string;
}

export async function probeCandidatePoints(
  client: CdpClient,
  sessionId: string,
  objectId: string,
  isStaticText: boolean,
  candidates: Array<{ x: number; y: number }>,
): Promise<{ ok: true; point: { x: number; y: number } } | { ok: false; fail: HitProbeFailure }> {
  let firstFail: HitProbeFailure | null = null;
  for (const pt of candidates) {
    const hitRes = await client.send<{
      result?: { value?: { ok: boolean; blocker?: string; reason?: string } };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>(
      'Runtime.callFunctionOn',
      {
        functionDeclaration: HIT_TEST_FN,
        objectId,
        arguments: [{ value: pt.x }, { value: pt.y }, { value: isStaticText }],
        returnByValue: true,
      },
      sessionId,
    );
    if (hitRes.exceptionDetails) {
      throw new Error(
        `Hit test failed: ${hitRes.exceptionDetails.exception?.description ?? hitRes.exceptionDetails.text}`,
      );
    }
    const hit = hitRes.result?.value;
    if (!hit || hit.ok) return { ok: true, point: pt };
    if (!firstFail) firstFail = { point: pt, blocker: hit.blocker, reason: hit.reason };
  }
  return { ok: false, fail: firstFail ?? { point: candidates[0], reason: 'hit test failed' } };
}

async function readViewportCandidates(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  force?: boolean,
): Promise<Array<{ x: number; y: number }> | null> {
  const boxes = await getElementBoxes(client, sessionId, ref);
  if (!boxes || boxes.length === 0) return null;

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
  const candidates = clipBoxesToViewport(boxes, vpW, vpH);
  if (candidates.length === 0) {
    if (!force) {
      throw new Error(
        `Element @${ref.ref} is outside the viewport after scrolling (${Math.round(boxes[0].left)},${Math.round(boxes[0].top)} in ${vpW}x${vpH}) — use --force to skip hit test`,
      );
    }
    return [{ x: boxes[0].centerX, y: boxes[0].centerY }];
  }
  return candidates;
}

/**
 * Scroll `ref` into view, read its real content quads / client rects, clip to
 * the current viewport, and verify via `elementFromPoint` along the composed
 * tree that a pointer event reaches `ref` (rescrolling to center once if covered).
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

  let candidates = await readViewportCandidates(client, sessionId, ref, options.force);
  if (!candidates || candidates.length === 0) return null;
  if (options.force) return candidates[0];

  const objectId = await getObjectIdForRef(client, sessionId, ref);
  if (!objectId) return candidates[0];

  const isStaticText = ref.role === 'StaticText';
  let probe = await probeCandidatePoints(client, sessionId, objectId, isStaticText, candidates);
  if (probe.ok) return probe.point;

  if (options.scroll !== false) {
    await scrollRefIntoView(client, sessionId, ref, 'center');
    const retryCandidates = await readViewportCandidates(
      client,
      sessionId,
      ref,
      options.force,
    ).catch(() => null);
    if (retryCandidates && retryCandidates.length > 0) {
      candidates = retryCandidates;
      probe = await probeCandidatePoints(client, sessionId, objectId, isStaticText, candidates);
      if (probe.ok) return probe.point;
    }
  }

  const { point, blocker, reason } = probe.fail;
  if (blocker) {
    throw new Error(
      `Element @${ref.ref} is covered by ${blocker} at (${Math.round(point.x)}, ${Math.round(point.y)}) — use --force to skip hit test`,
    );
  }
  throw new Error(
    `Element @${ref.ref} is not clickable at (${Math.round(point.x)}, ${Math.round(point.y)}): ${reason ?? 'hit test failed'}`,
  );
}
