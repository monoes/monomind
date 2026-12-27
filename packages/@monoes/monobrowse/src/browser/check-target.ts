import type { CdpClient } from './cdp.js';
import { probeCandidatePoints } from './clickable-point.js';
import { getClickablePoint, getObjectIdForRef } from './snapshot.js';
import type { ElementRef } from './types.js';

interface HiddenControlClassification {
  visuallyHidden?: boolean;
  unrelatedOverlay?: boolean;
  labelCount?: number;
}

const VISIBLE_LABELS_HELPER = `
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
  function isTransparentOrHidden(node) {
    for (var cur = node; cur; cur = composedParent(cur)) {
      var s = window.getComputedStyle(cur);
      if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return true;
    }
    return false;
  }
  function collectVisibleLabels(el) {
    var raw = el.labels ? Array.from(el.labels) : [];
    var anc = el.closest ? el.closest('label') : null;
    if (anc && anc.control === el && raw.indexOf(anc) === -1) raw.push(anc);
    return raw.filter(function(lbl) {
      if (!lbl || !lbl.isConnected || isTransparentOrHidden(lbl)) return false;
      var r = lbl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return true;
      if (window.getComputedStyle(lbl).display === 'contents') {
        return Array.from(lbl.children).some(function(ch) {
          if (ch === el || isTransparentOrHidden(ch)) return false;
          var cr = ch.getBoundingClientRect();
          return cr.width > 0 && cr.height > 0;
        });
      }
      return false;
    });
  }
`;

const CLASSIFY_HIDDEN_CONTROL_FN = `function() {
  ${VISIBLE_LABELS_HELPER}
  var el = this && this.nodeType === 1 ? this : (this && this.parentElement);
  if (!el || !el.isConnected) return { visuallyHidden: false, labelCount: 0 };

  var visibleLabels = collectVisibleLabels(el);
  var rect = el.getBoundingClientRect();
  var style = window.getComputedStyle(el);
  var vpW = window.innerWidth || 0;
  var vpH = window.innerHeight || 0;

  var zeroOrOffscreen =
    rect.width <= 0 ||
    rect.height <= 0 ||
    (vpW > 0 && vpH > 0 && (rect.right <= 0 || rect.bottom <= 0 || rect.left >= vpW || rect.top >= vpH));
  if (zeroOrOffscreen) {
    return { visuallyHidden: true, labelCount: visibleLabels.length };
  }

  var srOnlyClipped =
    (rect.width <= 1 && rect.height <= 1 && (style.overflow === 'hidden' || style.overflowX === 'hidden')) ||
    style.clip === 'rect(0px, 0px, 0px, 0px)' ||
    (style.clipPath && style.clipPath !== 'none' && style.clipPath.indexOf('inset(') === 0);

  var selfInvisible =
    isTransparentOrHidden(el) ||
    style.pointerEvents === 'none' ||
    srOnlyClipped ||
    (el.tagName === 'INPUT' && (style.appearance === 'none' || style.webkitAppearance === 'none'));

  var cx = Math.max(0, Math.min(vpW - 1, rect.left + rect.width / 2));
  var cy = Math.max(0, Math.min(vpH - 1, rect.top + rect.height / 2));
  var blocker = document.elementFromPoint(cx, cy);
  while (blocker && blocker.shadowRoot && typeof blocker.shadowRoot.elementFromPoint === 'function') {
    var inner = blocker.shadowRoot.elementFromPoint(cx, cy);
    if (!inner || inner === blocker) break;
    blocker = inner;
  }

  if (blocker && !composedContains(el, blocker)) {
    var sharedLocalParent =
      el.parentElement &&
      el.parentElement !== document.body &&
      el.parentElement !== document.documentElement &&
      composedContains(el.parentElement, blocker);
    for (var cur = blocker; cur && cur !== document.body && cur !== document.documentElement; cur = composedParent(cur)) {
      if (composedContains(cur, el)) break;
      var cs = window.getComputedStyle(cur);
      if (cs.position === 'fixed' || cs.position === 'sticky') {
        return { visuallyHidden: false, unrelatedOverlay: true, labelCount: visibleLabels.length };
      }
      var role = ((cur.getAttribute && cur.getAttribute('role')) || '').toLowerCase();
      if (
        cur.tagName === 'DIALOG' ||
        role === 'dialog' ||
        role === 'alertdialog' ||
        (cur.getAttribute && cur.getAttribute('aria-modal') === 'true')
      ) {
        return { visuallyHidden: false, unrelatedOverlay: true, labelCount: visibleLabels.length };
      }
      if (!sharedLocalParent && vpW > 0 && vpH > 0) {
        var br = cur.getBoundingClientRect();
        var area = br.width * br.height;
        if (area >= vpW * vpH * 0.25 && area > Math.max(1, rect.width * rect.height) * 4) {
          return { visuallyHidden: false, unrelatedOverlay: true, labelCount: visibleLabels.length };
        }
      }
    }
  }

  if (selfInvisible) {
    return { visuallyHidden: true, labelCount: visibleLabels.length };
  }

  if (el.tagName === 'INPUT' && blocker && !composedContains(el, blocker)) {
    var br2 = blocker.getBoundingClientRect();
    var compactBlocker = br2.width <= Math.max(rect.width * 4, 120) && br2.height <= Math.max(rect.height * 4, 80);
    var nonOtherControl = ['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].indexOf(blocker.tagName) === -1;
    var sameWrapper =
      (el.parentElement && el.parentElement !== document.body && el.parentElement.contains(blocker)) ||
      el.nextElementSibling === blocker ||
      el.previousElementSibling === blocker;
    if (compactBlocker && nonOtherControl && sameWrapper) {
      return { visuallyHidden: true, labelCount: visibleLabels.length };
    }
  }

  return { visuallyHidden: false, labelCount: visibleLabels.length };
}`;

const READ_LABEL_CANDIDATES_FN = `function(index, blockMode) {
  ${VISIBLE_LABELS_HELPER}
  var el = this && this.nodeType === 1 ? this : (this && this.parentElement);
  if (!el || !el.isConnected) return [];
  var labels = collectVisibleLabels(el);
  var lbl = labels[index];
  if (!lbl) return [];
  if (blockMode && typeof lbl.scrollIntoView === 'function') {
    lbl.scrollIntoView({ behavior: 'instant', block: blockMode, inline: blockMode });
  }
  var rects = Array.from(lbl.getClientRects());
  if (rects.length === 0 && window.getComputedStyle(lbl).display === 'contents') {
    for (var i = 0; i < lbl.children.length; i++) {
      var ch = lbl.children[i];
      if (ch !== el && !isTransparentOrHidden(ch)) {
        rects.push.apply(rects, Array.from(ch.getClientRects()));
      }
    }
  }
  var vpW = window.innerWidth || 0;
  var vpH = window.innerHeight || 0;
  var pts = [];
  for (var j = 0; j < rects.length; j++) {
    var r = rects[j];
    if (r.width <= 0 || r.height <= 0) continue;
    var cL = vpW > 0 ? Math.max(0, r.left) : r.left;
    var cR = vpW > 0 ? Math.min(vpW, r.right) : r.right;
    var cT = vpH > 0 ? Math.max(0, r.top) : r.top;
    var cB = vpH > 0 ? Math.min(vpH, r.bottom) : r.bottom;
    if (cR <= cL || cB <= cT) continue;
    var cy = (cT + cB) / 2;
    var inset = Math.min(6, (cR - cL) / 4);
    pts.push({ x: (cL + cR) / 2, y: cy });
    if (cR - cL > 4) {
      pts.push({ x: cL + inset, y: cy });
      pts.push({ x: cR - inset, y: cy });
    }
  }
  return pts;
}`;

async function probeVisibleLabel(
  client: CdpClient,
  sessionId: string,
  objectId: string,
  index: number,
): Promise<
  | { kind: 'ok'; point: { x: number; y: number } }
  | { kind: 'offscreen' }
  | { kind: 'blocked'; point: { x: number; y: number }; blocker?: string; reason?: string }
> {
  for (const mode of ['nearest', 'center'] as const) {
    const res = await client
      .send<{ result?: { value?: Array<{ x: number; y: number }> } }>(
        'Runtime.callFunctionOn',
        {
          functionDeclaration: READ_LABEL_CANDIDATES_FN,
          objectId,
          arguments: [{ value: index }, { value: mode }],
          returnByValue: true,
        },
        sessionId,
      )
      .catch(() => null);
    const candidates = res?.result?.value ?? [];
    if (candidates.length === 0) {
      if (mode === 'center') return { kind: 'offscreen' };
      continue;
    }
    const probe = await probeCandidatePoints(client, sessionId, objectId, false, candidates);
    if (probe.ok) return { kind: 'ok', point: probe.point };
    if (mode === 'center') {
      return {
        kind: 'blocked',
        point: probe.fail.point,
        blocker: probe.fail.blocker,
        reason: probe.fail.reason,
      };
    }
  }
  return { kind: 'offscreen' };
}

export async function resolveCheckClickTarget(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  options: { force?: boolean } = {},
): Promise<{ point: { x: number; y: number } | null; objectId: string }> {
  let hitErr: unknown = null;
  let directPoint: { x: number; y: number } | null = null;
  try {
    directPoint = await getClickablePoint(client, sessionId, ref);
  } catch (err) {
    hitErr = err;
  }

  const objectId = await getObjectIdForRef(client, sessionId, ref);
  if (!objectId) {
    if (hitErr && !options.force) throw hitErr;
    throw new Error(`Cannot check: ref @${ref.ref} not found in DOM`);
  }

  if (directPoint) return { point: directPoint, objectId };

  const classifyRes = await client
    .send<{ result?: { value?: HiddenControlClassification } }>(
      'Runtime.callFunctionOn',
      { functionDeclaration: CLASSIFY_HIDDEN_CONTROL_FN, objectId, returnByValue: true },
      sessionId,
    )
    .catch(() => null);
  const info = classifyRes?.result?.value;
  const labelCount = typeof info?.labelCount === 'number' ? info.labelCount : 0;

  let blockedLabel: { point: { x: number; y: number }; blocker?: string; reason?: string } | null =
    null;
  if (labelCount > 0 && (info?.visuallyHidden || options.force || !info?.unrelatedOverlay)) {
    for (let i = 0; i < labelCount; i++) {
      const lbl = await probeVisibleLabel(client, sessionId, objectId, i);
      if (lbl.kind === 'ok') return { point: lbl.point, objectId };
      if (lbl.kind === 'blocked' && !blockedLabel) blockedLabel = lbl;
    }
  }

  if (options.force) return { point: null, objectId };

  if (blockedLabel) {
    const { point, blocker, reason } = blockedLabel;
    if (blocker) {
      throw new Error(
        `Element @${ref.ref} is covered by ${blocker} at (${Math.round(point.x)}, ${Math.round(point.y)}) — use --force to skip hit test`,
      );
    }
    throw new Error(
      `Element @${ref.ref} is not clickable at (${Math.round(point.x)}, ${Math.round(point.y)}): ${reason ?? 'hit test failed'}`,
    );
  }

  if (info?.visuallyHidden === true) {
    return { point: null, objectId };
  }

  if (hitErr) throw hitErr;
  return { point: null, objectId };
}
