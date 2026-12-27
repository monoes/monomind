import { getCurrentTitle, getCurrentUrl } from './browser.js';
import type { CdpClient } from './cdp.js';
import type { ElementRef, SnapshotOptions, SnapshotResult } from './types.js';
import { INTERACTIVE_ROLES } from './types.js';

interface AXNode {
  nodeId: number;
  role?: { value: string };
  name?: { value: string };
  description?: { value: string };
  value?: { value: string };
  properties?: Array<{ name: string; value: { value: unknown } }>;
  backendDOMNodeId?: number;
  parentId?: number;
  childIds?: number[];
  ignored?: boolean;
  ignoredReasons?: unknown[];
}

export async function captureSnapshot(
  client: CdpClient,
  sessionId: string,
  options: SnapshotOptions = {},
): Promise<SnapshotResult> {
  const { interactiveOnly = false, compact = false, maxDepth, selector } = options;

  // If a selector scope is requested, resolve it to a backendDOMNodeId and use getPartialAXTree
  let nodes: AXNode[];
  if (selector) {
    const doc = await client.send<{ root: { nodeId: number } }>('DOM.getDocument', {}, sessionId);
    const found = await client
      .send<{ nodeId: number }>(
        'DOM.querySelector',
        { nodeId: doc.root.nodeId, selector },
        sessionId,
      )
      .catch(() => ({ nodeId: 0 }));

    if (found.nodeId) {
      const partial = await client
        .send<{ nodes: AXNode[] }>(
          'Accessibility.getPartialAXTree',
          { nodeId: found.nodeId, fetchRelatives: false },
          sessionId,
        )
        .catch(async () =>
          client.send<{ nodes: AXNode[] }>('Accessibility.getFullAXTree', {}, sessionId),
        );
      nodes = partial.nodes;
    } else {
      const full = await client.send<{ nodes: AXNode[] }>(
        'Accessibility.getFullAXTree',
        {},
        sessionId,
      );
      nodes = full.nodes;
    }
  } else {
    const full = await client.send<{ nodes: AXNode[] }>(
      'Accessibility.getFullAXTree',
      {},
      sessionId,
    );
    nodes = full.nodes;
  }

  const url = await getCurrentUrl(client, sessionId);
  const title = await getCurrentTitle(client, sessionId);

  const refs = new Map<string, ElementRef>();
  const nodeMap = new Map<number, AXNode>();
  for (const node of nodes) nodeMap.set(node.nodeId, node);

  let refCounter = 1;
  const lines: string[] = [];

  const processNode = (node: AXNode, depth: number) => {
    // Transparent/structural nodes don't consume depth budget — check before maxDepth
    if (node.ignored) {
      if (node.childIds) {
        for (const childId of node.childIds) {
          const child = nodeMap.get(childId);
          if (child) processNode(child, depth);
        }
      }
      return;
    }

    const role = node.role?.value ?? 'generic';

    if (role === 'none' || role === 'generic' || role === 'inlineTextBox') {
      if (node.childIds) {
        for (const childId of node.childIds) {
          const child = nodeMap.get(childId);
          if (child) processNode(child, depth);
        }
      }
      return;
    }

    // Only enforce maxDepth for real rendered roles
    if (maxDepth !== undefined && depth > maxDepth) return;

    const name = node.name?.value ?? '';
    const description = node.description?.value;

    const isInteractive = INTERACTIVE_ROLES.has(role.toLowerCase());

    if (interactiveOnly && !isInteractive) {
      if (node.childIds) {
        for (const childId of node.childIds) {
          const child = nodeMap.get(childId);
          if (child) processNode(child, depth);
        }
      }
      return;
    }

    const props = extractProperties(node);
    const refKey = `e${refCounter++}`;
    const elemRef: ElementRef = {
      ref: refKey,
      role,
      name,
      description,
      placeholder: props.placeholder,
      value: props.value,
      disabled: props.disabled,
      checked: props.checked,
      expanded: props.expanded,
      nodeId: node.nodeId,
      backendDOMNodeId: node.backendDOMNodeId,
    };
    refs.set(refKey, elemRef);

    const indent = compact ? '' : '  '.repeat(depth);
    const attrParts: string[] = [`ref=${refKey}`];
    if (props.value !== undefined) attrParts.push(`value="${props.value}"`);
    if (props.disabled) attrParts.push('disabled');
    if (props.checked !== undefined) attrParts.push(`checked=${props.checked}`);
    if (props.expanded !== undefined) attrParts.push(`expanded=${props.expanded}`);
    if (props.placeholder) attrParts.push(`placeholder="${props.placeholder}"`);
    if (props.required) attrParts.push('required');

    const nameStr = name ? ` "${name}"` : '';
    const descStr = description && !compact ? ` (${description})` : '';
    const attrsStr = ` [${attrParts.join(', ')}]`;

    lines.push(`${indent}${role}${nameStr}${descStr}${attrsStr}`);

    if (node.childIds) {
      for (const childId of node.childIds) {
        const child = nodeMap.get(childId);
        if (child) processNode(child, depth + 1);
      }
    }
  };

  // Find root nodes — for partial trees parentId may point outside the set; use filter to handle forests
  const ids = new Set(nodes.map((n) => n.nodeId));
  const roots = nodes.filter((n) => n.parentId === undefined || !ids.has(n.parentId));
  for (const root of roots) processNode(root, 0);

  return { text: lines.join('\n'), refs, url, title };
}

function extractProperties(node: AXNode): {
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  expanded?: boolean;
  placeholder?: string;
  required?: boolean;
} {
  const result: ReturnType<typeof extractProperties> = {};
  if (!node.properties) return result;

  for (const prop of node.properties) {
    switch (prop.name) {
      case 'value':
        if (prop.value.value != null) result.value = String(prop.value.value);
        break;
      case 'disabled':
        result.disabled = Boolean(prop.value.value);
        break;
      case 'checked':
        result.checked = prop.value.value === 'true' || prop.value.value === true;
        break;
      case 'expanded':
        result.expanded = prop.value.value === 'true' || prop.value.value === true;
        break;
      case 'placeholder':
        result.placeholder = String(prop.value.value ?? '');
        break;
      case 'required':
        result.required = Boolean(prop.value.value);
        break;
    }
  }

  if (node.value?.value !== undefined && result.value === undefined) {
    result.value = String(node.value.value);
  }

  return result;
}

export async function resolveRef(
  _client: CdpClient,
  _sessionId: string,
  refs: Map<string, ElementRef>,
  refKey: string,
): Promise<ElementRef> {
  const ref = refs.get(refKey);
  if (!ref) throw new Error(`Element ref @${refKey} not found. Run snapshot first.`);
  return ref;
}

export async function getObjectIdForRef(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
): Promise<string | null> {
  if (!ref.backendDOMNodeId) return null;

  const result = await client.send<{ object: { objectId?: string } }>(
    'DOM.resolveNode',
    { backendNodeId: ref.backendDOMNodeId },
    sessionId,
  );
  return result.object?.objectId ?? null;
}

/**
 * Returns the element's content box — but `x`/`y` are the CENTER point
 * (averaged across all four corners of CDP's content quad), not the
 * top-left origin a `getBoundingClientRect()`-style box normally implies.
 * This is deliberate: every caller in this file (clickElement, fillElement,
 * hoverElement, dragElement, ...) uses box.x/box.y directly as the
 * interaction target, which should land at the element's center. Do NOT
 * add width/2 or height/2 to these values — that double-offsets away from
 * the element (see issue #15). If you need the true top-left origin, derive
 * it as `x - width / 2, y - height / 2`.
 */
export async function getElementBox(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
): Promise<{ x: number; y: number; width: number; height: number } | null> {
  if (!ref.backendDOMNodeId) return null;

  try {
    const result = await client.send<{
      model: {
        content: number[];
        border: number[];
        margin: number[];
        padding: number[];
        width: number;
        height: number;
      };
    }>('DOM.getBoxModel', { backendNodeId: ref.backendDOMNodeId }, sessionId);

    const content = result.model?.content;
    if (!content || content.length < 8) return null;

    const x = (content[0] + content[2] + content[4] + content[6]) / 4;
    const y = (content[1] + content[3] + content[5] + content[7]) / 4;
    return { x, y, width: result.model.width, height: result.model.height };
  } catch {
    return null;
  }
}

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

/**
 * Scroll `ref` into view, re-read its box model, clip to the current viewport,
 * and verify with `elementFromPoint` along the composed tree that a pointer
 * event at that point will reach `ref`.
 */
export async function getClickablePoint(
  client: CdpClient,
  sessionId: string,
  ref: ElementRef,
  options: { force?: boolean } = {},
): Promise<{ x: number; y: number } | null> {
  if (!ref.backendDOMNodeId) return null;

  try {
    await client.send(
      'DOM.scrollIntoViewIfNeeded',
      { backendNodeId: ref.backendDOMNodeId },
      sessionId,
    );
  } catch {
    const scrollObjId = await getObjectIdForRef(client, sessionId, ref).catch(() => null);
    if (scrollObjId) {
      await client
        .send(
          'Runtime.callFunctionOn',
          {
            functionDeclaration:
              'function() { var el = this && this.nodeType === 1 ? this : (this && (this.assignedSlot || this.parentElement || (this.parentNode && this.parentNode.host))); if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ behavior: "instant", block: "center" }); }',
            objectId: scrollObjId,
            returnByValue: true,
          },
          sessionId,
        )
        .catch(() => undefined);
    }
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
