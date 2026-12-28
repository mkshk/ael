// A page as an outline for the agent (browser.snapshot; decision 0024): what Chromium's accessibility tree says is
// there, one line per heading, piece of text and element, each element the agent can act on with a ref (e12).
//
//   heading "Sign in" (level 1)
//   form "Sign in":
//     textbox "Email" [e1] required
//     textbox "Password" [e2] password: the person enters it
//     button "Sign in" [e3]
//   link "Forgot your password?" [e4] -> /reset
//
// The tree comes from the browser (Accessibility.getFullAXTree), not from the page's own script, so a page cannot
// hide an element from it or rename one in it except as the accessible name it shows to everyone. Pure: the tab
// (./tab.ts) fetches the nodes and keeps the refs.

/** The parts of a CDP Accessibility.AXNode this reads. */
export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

export interface OutlineOptions {
  /** The ref for an element (by its DOM node), assigning one if it has none yet. */
  refFor: (backendNodeId: number) => string;
  /** DOM nodes that are password fields: never shown with a value. */
  passwords: ReadonlySet<number>;
  maxChars: number;
  /** Only lines that mention this text (browser.find), case ignored. */
  filter?: string | null;
}

export interface Outline {
  text: string;
  /** Elements given a ref in the text. */
  elements: number;
  truncated: boolean;
}

export const ACTIONABLE = new Set([
  'link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'treeitem', 'textField', 'TextField', 'PopUpButton',
  'ComboBoxMenuButton', 'ComboBoxGrouping', 'ToggleButton', 'DisclosureTriangle', 'scrollbar',
]);
const VALUED = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'textField', 'TextField']);
const CHECKED = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio']);
/** Containers shown as a line with what they hold indented under it. */
const CONTAINERS = new Set(['form', 'dialog', 'alertdialog', 'alert', 'navigation', 'main', 'search', 'table', 'list', 'menu', 'tablist', 'radiogroup', 'grid', 'tree']);
/** Containers shown only when they have a name. */
const NAMED_CONTAINERS = new Set(['region', 'group', 'complementary', 'banner', 'contentinfo', 'article', 'figure']);
/** Where a run of text ends. */
const BLOCKS = new Set(['paragraph', 'listitem', 'row', 'cell', 'gridcell', 'columnheader', 'rowheader', 'LabelText', 'blockquote', 'caption', 'term', 'definition', 'LineBreak', 'separator']);
const SKIP = new Set(['InlineTextBox']);
const MAX_LINE = 400;

function str(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
}

function prop(node: AXNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value?.value;
}

function quote(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return JSON.stringify(one.length > 160 ? `${one.slice(0, 157)}…` : one);
}

/** The path and query of a link, or the whole URL when it goes to another site. */
function shortUrl(url: string, base: string): string {
  try {
    const u = new URL(url, base || undefined);
    const b = base ? new URL(base) : null;
    if (b && u.origin === b.origin) return `${u.pathname}${u.search}`.slice(0, 200);
    return u.href.slice(0, 200);
  } catch {
    return url.slice(0, 200);
  }
}

export function outline(nodes: readonly AXNode[], options: OutlineOptions, pageUrl = ''): Outline {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId || !byId.has(n.parentId)) ?? nodes[0];
  const lines: string[] = [];
  const filter = options.filter?.toLowerCase() ?? null;
  let size = 0;
  let truncated = false;
  let elements = 0;
  let text: string[] = [];
  let textDepth = 0;

  const push = (depth: number, line: string): boolean => {
    if (truncated) return false;
    const full = `${'  '.repeat(depth)}${line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line}`;
    if (filter && !full.toLowerCase().includes(filter)) return true;
    if (size + full.length + 1 > options.maxChars) {
      truncated = true;
      return false;
    }
    lines.push(full);
    size += full.length + 1;
    return true;
  };
  const flush = (): void => {
    if (text.length === 0) return;
    const joined = text.join(' ').replace(/\s+/g, ' ').trim();
    text = [];
    if (joined) push(textDepth, `text: ${joined}`);
  };

  const element = (node: AXNode, role: string, depth: number): void => {
    const id = node.backendDOMNodeId;
    if (id === undefined) return;
    const name = str(node.name?.value);
    const ref = options.refFor(id);
    const parts = [`${role}${name ? ` ${quote(name)}` : ''} [${ref}]`];
    const password = options.passwords.has(id);
    if (password) parts.push('password: the person enters it');
    else if (VALUED.has(role)) {
      const value = str(node.value?.value);
      if (value) parts.push(`value ${quote(value)}`);
    }
    if (CHECKED.has(role)) {
      const checked = str(prop(node, 'checked'));
      parts.push(checked === 'true' ? 'checked' : checked === 'mixed' ? 'partly checked' : 'unchecked');
    }
    if (prop(node, 'pressed') === 'true' || prop(node, 'pressed') === true) parts.push('pressed');
    if (prop(node, 'expanded') !== undefined) parts.push(prop(node, 'expanded') === true || prop(node, 'expanded') === 'true' ? 'expanded' : 'collapsed');
    if (prop(node, 'selected') === true || prop(node, 'selected') === 'true') parts.push('selected');
    if (prop(node, 'required') === true || prop(node, 'required') === 'true') parts.push('required');
    if (prop(node, 'disabled') === true || prop(node, 'disabled') === 'true') parts.push('disabled');
    if (prop(node, 'readonly') === true || prop(node, 'readonly') === 'true') parts.push('read-only');
    if (prop(node, 'focused') === true || prop(node, 'focused') === 'true') parts.push('focused');
    const url = str(prop(node, 'url'));
    if (role === 'link' && url) parts.push(`-> ${shortUrl(url, pageUrl)}`);
    if (push(depth, parts.join(' '))) elements += 1;
  };

  const visit = (node: AXNode | undefined, depth: number, inside: boolean): void => {
    if (!node || truncated) return;
    const role = str(node.role?.value);
    if (SKIP.has(role)) return;
    const children = (node.childIds ?? []).map((id) => byId.get(id));
    if (node.ignored) {
      for (const c of children) visit(c, depth, inside);
      return;
    }
    if (role === 'StaticText') {
      if (inside) return; // an element's name says it already
      const t = str(node.name?.value);
      if (t.trim()) {
        if (text.length === 0) textDepth = depth;
        text.push(t);
      }
      return;
    }
    if (role === 'heading') {
      flush();
      const level = str(prop(node, 'level'));
      push(depth, `heading ${quote(str(node.name?.value))}${level ? ` (level ${level})` : ''}`);
      return;
    }
    if (ACTIONABLE.has(role)) {
      flush();
      element(node, role, depth);
      // A list box or a combo box holds its options; a link or button holds nothing else worth a line.
      if (role === 'listbox' || role === 'combobox' || role === 'menu' || role === 'tree') for (const c of children) visit(c, depth + 1, false);
      return;
    }
    if (role === 'img' || role === 'image') {
      const name = str(node.name?.value);
      if (name) {
        flush();
        push(depth, `image ${quote(name)}`);
      }
      return;
    }
    const name = str(node.name?.value);
    if (CONTAINERS.has(role) || (NAMED_CONTAINERS.has(role) && name)) {
      flush();
      const at = lines.length;
      const before = size;
      const head = `${role}${name ? ` ${quote(name)}` : ''}:`;
      if (!push(depth, head)) return;
      const count = lines.length;
      for (const c of children) visit(c, depth + 1, false);
      flush();
      if (lines.length === count && !filter) {
        lines.splice(at, 1); // nothing in it: no line for it
        size = before;
      }
      return;
    }
    if (role === 'Iframe' || role === 'iframe') {
      flush();
      push(depth, `frame${name ? ` ${quote(name)}` : ''}`);
      return;
    }
    const block = BLOCKS.has(role);
    if (block) flush();
    for (const c of children) visit(c, depth, inside);
    if (block) flush();
  };

  visit(root, 0, false);
  flush();
  return { text: lines.join('\n'), elements, truncated };
}
