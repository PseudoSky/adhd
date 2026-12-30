/**
 * @adhd/stealth-core-browser: src/lib/webauthn/page.ts
 *
 * Read a page's visible fields and controls, and click one, through the CDP DOM and Input domains only (never
 * `Runtime.evaluate`). The main document only: frames and shadow roots are not addressable by a plain selector.
 */
import type { PageControl, PageField, PageHints } from './types.js';

/** The one command sender the ceremony needs; a `CdpSession` satisfies it. */
export interface CdpSender {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
}

interface DomNode {
  nodeId: number;
  nodeType: number;
  localName: string;
  nodeValue: string;
  attributes?: string[];
  children?: DomNode[];
}

const MAX_ITEMS = 30;
const MAX_TEXT = 1500;
const MAX_LABEL = 120;
const SKIP = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'head',
  'svg',
]);
const BUTTON_INPUTS = new Set(['button', 'submit', 'reset', 'image']);

interface Element {
  node: DomNode;
  attrs: Record<string, string>;
  path: string;
}

function attributes(node: DomNode): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i + 1 < (node.attributes?.length ?? 0); i += 2)
    out[node.attributes![i]!] = node.attributes![i + 1]!;
  return out;
}

const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();

function textOf(node: DomNode): string {
  if (node.nodeType === 3) return node.nodeValue;
  if (SKIP.has(node.localName)) return '';
  return (node.children ?? []).map(textOf).join(' ');
}

/** Every element of the document with a selector path that matches only it. */
function elements(root: DomNode): Element[] {
  const out: Element[] = [];
  const walk = (node: DomNode, path: string): void => {
    const seen = new Map<string, number>();
    for (const child of node.children ?? []) {
      if (child.nodeType !== 1) continue;
      const nth = (seen.get(child.localName) ?? 0) + 1;
      seen.set(child.localName, nth);
      if (SKIP.has(child.localName)) continue;
      const attrs = attributes(child);
      const id = attrs['id'];
      const here =
        id && /^[A-Za-z][\w-]*$/.test(id)
          ? `#${id}`
          : `${path ? `${path} > ` : ''}${child.localName}:nth-of-type(${nth})`;
      out.push({ node: child, attrs, path: here });
      walk(child, here);
    }
  };
  walk(root, '');
  return out;
}

/** A node with no box model is not rendered. */
async function rendered(cdp: CdpSender, nodeId: number): Promise<boolean> {
  try {
    await cdp.send('DOM.getBoxModel', { nodeId });
    return true;
  } catch {
    return false;
  }
}

export async function readPageHints(
  cdp: CdpSender,
  url: string,
): Promise<PageHints> {
  const { root } = await cdp.send<{ root: DomNode }>('DOM.getDocument', {
    depth: -1,
  });
  const all = elements(root);
  const labels = new Map(
    all
      .filter((e) => e.node.localName === 'label' && e.attrs['for'])
      .map((e) => [e.attrs['for']!, clean(textOf(e.node))]),
  );
  const fields: PageField[] = [];
  const controls: PageControl[] = [];
  for (const e of all) {
    const tag = e.node.localName;
    const type = (e.attrs['type'] ?? '').toLowerCase();
    if (tag === 'input' && type === 'hidden') continue;
    const isButtonInput = tag === 'input' && BUTTON_INPUTS.has(type);
    const isField =
      (tag === 'input' && !isButtonInput) ||
      tag === 'select' ||
      tag === 'textarea';
    const isControl =
      isButtonInput ||
      tag === 'button' ||
      tag === 'a' ||
      e.attrs['role'] === 'button';
    if (!isField && !isControl) continue;
    if ((isField ? fields.length : controls.length) >= MAX_ITEMS) continue;
    if (!(await rendered(cdp, e.node.nodeId))) continue;
    if (isField) {
      const label =
        (e.attrs['id'] && labels.get(e.attrs['id'])) ||
        e.attrs['aria-label'] ||
        e.attrs['placeholder'] ||
        e.attrs['name'] ||
        '';
      // Only whether the markup carries a value; the value itself is never copied out.
      fields.push({
        selector: e.path,
        type: tag === 'input' ? type || 'text' : tag,
        label: clean(label).slice(0, MAX_LABEL),
        filled: e.attrs['value'] ? 'yes' : 'no',
      });
    } else {
      // For a button input the value attribute is its caption.
      const text =
        clean(textOf(e.node)) ||
        e.attrs['aria-label'] ||
        (isButtonInput ? e.attrs['value'] : '') ||
        e.attrs['title'] ||
        '';
      if (text)
        controls.push({
          selector: e.path,
          text: clean(text).slice(0, MAX_LABEL),
        });
    }
  }
  const title = all.find((e) => e.node.localName === 'title');
  const body = all.find((e) => e.node.localName === 'body');
  return {
    url,
    title: title
      ? clean(textOf(title.node))
      : await cdp
          .send<{
            entries: Array<{ title: string }>;
            currentIndex: number;
          }>('Page.getNavigationHistory')
          .then((h) => h.entries[h.currentIndex]?.title ?? ''),
    text: body ? clean(textOf(body.node)).slice(0, MAX_TEXT) : '',
    fields,
    controls,
  };
}

/** Click the middle of the first element matching `selector`. False when there is no such rendered element yet. */
export async function clickSelector(
  cdp: CdpSender,
  selector: string,
): Promise<boolean> {
  const { root } = await cdp.send<{ root: { nodeId: number } }>(
    'DOM.getDocument',
    { depth: 0 },
  );
  const { nodeId } = await cdp.send<{ nodeId: number }>('DOM.querySelector', {
    nodeId: root.nodeId,
    selector,
  });
  if (!nodeId) return false;
  let quad: number[];
  try {
    await cdp.send('DOM.scrollIntoViewIfNeeded', { nodeId });
    quad = (
      await cdp.send<{ model: { content: number[] } }>('DOM.getBoxModel', {
        nodeId,
      })
    ).model.content;
  } catch {
    return false;
  }
  const x = (quad[0]! + quad[4]!) / 2;
  const y = (quad[1]! + quad[5]!) / 2;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  return true;
}
