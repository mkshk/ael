// One tab of a run's browser window, driven over the Chrome DevTools Protocol (decision 0024): the same for AEL's
// own browser and for Chrome or Edge. It reads the page as an outline with refs (./snapshot.ts), tells the engine
// an element's facts (what ael.browsing.risk judges), and acts: trusted mouse and key events, as a person's.
//
// What it reads of an element it reads in an isolated world of its own (as browser.fetch does), where the page's
// script cannot redefine the DOM's properties to lie about a button or a form. Refs belong to a document: a
// navigation of the tab's page ends them, and an action with an old ref fails with `not_found`.
import { createHash } from 'node:crypto';
import { CdpError, type Cdp } from './cdp';
import { keyEvents, planKeys } from './keys';
import { outline, type AXNode } from './snapshot';

export const WORLD_NAME = 'ael-browsing';
const SETTLE_MS = 400;
const NAVIGATION_WAIT_MS = 15_000;
const MAX_DIALOGS = 10;

export class TabError extends Error {
  constructor(
    readonly code: 'not_found' | 'changed' | 'failed' | 'timeout' | 'blocked' | 'not_editable' | 'refused' | 'unsupported',
    message: string,
  ) {
    super(message);
  }
}

/** An element's facts, as the engine's ael.browsing.clean_element reads them. */
export interface ElementFacts {
  ref: string | null;
  tag: string;
  role: string | null;
  name: string | null;
  input_type: string | null;
  autocomplete: string | null;
  field_name: string | null;
  href: string | null;
  editable: boolean;
  disabled: boolean;
  checked: boolean | null;
  submits: boolean;
  form: { method: string; action: string | null } | null;
  multiline: boolean;
  file_input: boolean;
  multiple: boolean;
  frame_url: string;
  fingerprint: string;
}

interface RefNode {
  backendNodeId: number;
  frameId: string;
}

interface Point {
  x: number;
  y: number;
}

// Runs in the isolated world with `this` the element: only DOM properties, which the page cannot redefine there.
const FACTS = `function () {
  const el = this, doc = el.ownerDocument || document;
  const tag = (el.tagName || '').toLowerCase();
  const attr = (n) => (el.getAttribute ? el.getAttribute(n) : null);
  let type = null;
  if (tag === 'input') type = (attr('type') || 'text').toLowerCase();
  else if (tag === 'button') type = (attr('type') || 'submit').toLowerCase();
  const form = el.form || (el.closest ? el.closest('form') : null);
  const submitter = (tag === 'button' && type === 'submit') || (tag === 'input' && (type === 'submit' || type === 'image'));
  let method = null, action = null;
  if (form) {
    method = ((submitter && attr('formmethod')) || form.getAttribute('method') || 'get').toLowerCase();
    const raw = (submitter && attr('formaction')) || form.getAttribute('action') || '';
    try { action = new URL(raw, doc.baseURI).href; } catch (e) { action = doc.URL; }
  }
  const texty = ['text', 'search', 'email', 'url', 'tel', 'number', 'password', 'date', 'datetime-local', 'month', 'week', 'time'];
  const editable = !el.disabled && !el.readOnly && ((tag === 'input' && texty.includes(type)) || tag === 'textarea' || !!el.isContentEditable);
  let checked = null;
  if (tag === 'input' && (type === 'checkbox' || type === 'radio')) checked = !!el.checked;
  else if (attr('aria-checked') === 'true' || attr('aria-checked') === 'false') checked = attr('aria-checked') === 'true';
  const link = el.closest ? el.closest('a[href]') : null;
  return {
    tag, input_type: type, autocomplete: attr('autocomplete'),
    field_name: attr('name') || el.id || attr('aria-label') || attr('placeholder') || null,
    href: link ? link.href : null, editable,
    disabled: el.disabled === true || attr('aria-disabled') === 'true',
    checked, submits: !!(form && submitter), form: form ? { method, action } : null,
    multiline: tag === 'textarea' || !!el.isContentEditable,
    file_input: tag === 'input' && type === 'file', multiple: !!el.multiple,
    frame_url: doc.URL, connected: el.isConnected,
  };
}`;

const HIT = `function (x, y) {
  const doc = this.ownerDocument || document;
  if (doc !== document) return true; // in a frame: its own coordinates differ, so no check
  const hit = document.elementFromPoint(x, y);
  return !!hit && (hit === this || this.contains(hit) || (hit.shadowRoot && hit.shadowRoot.contains(this)));
}`;

const SELECT_ALL = `function () {
  if (this.isContentEditable) {
    const doc = this.ownerDocument, range = doc.createRange();
    range.selectNodeContents(this);
    const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(range);
  } else if (typeof this.setSelectionRange === 'function') {
    try { this.setSelectionRange(0, this.value.length); } catch (e) { if (this.select) this.select(); }
  } else if (this.select) this.select();
}`;

const CHOOSE = `function (values) {
  if ((this.tagName || '').toLowerCase() !== 'select') return { error: 'not_select' };
  const want = values.map((v) => String(v).trim().toLowerCase());
  let found = 0;
  for (const o of this.options) {
    const hit = want.includes(o.value.toLowerCase()) || want.includes(o.label.trim().toLowerCase()) || want.includes((o.textContent || '').trim().toLowerCase());
    if (this.multiple) o.selected = hit;
    else if (hit && !found) o.selected = true;
    if (hit) found += 1;
  }
  if (!found) return { error: 'no_option', options: Array.from(this.options).slice(0, 30).map((o) => o.label) };
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
}`;

const TEXT_OF = `function (max) {
  const t = (this.innerText !== undefined ? this.innerText : this.textContent) || '';
  return { text: t.length > max ? t.slice(0, max) : t, truncated: t.length > max };
}`;

export interface TabOptions {
  id: string;
  cdp: Cdp;
  /** The page's URL and title as the browser knows them. */
  url: () => string;
  title: () => string;
  /** Whether the person has the window: a dialog is then shown to them rather than dismissed. */
  personHasIt: () => boolean;
  /** Shows a page's dialog to the person; resolves to their choice (accept, and text for a prompt), or to null when the
   *  browser shows the dialog to them itself (Chrome and Edge). */
  askPerson: (kind: string, message: string, defaultPrompt: string) => Promise<{ accept: boolean; text?: string } | null>;
  platform: NodeJS.Platform;
  /** Settles once the contents have a page: protocol commands sent before that wait for ever. */
  loaded?: Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
}

export class Tab {
  readonly id: string;
  private readonly cdp: Cdp;
  private refs = new Map<number, string>(); // backend node id -> ref, for the current document
  private nodes = new Map<string, RefNode>(); // ref -> node
  private next = 1;
  private worlds = new Map<string, number>(); // frame id -> isolated world's context id
  private mainFrame = '';
  private status = 0;
  private loads = 0;
  private navigations = 0;
  private readonly dialogs: string[] = [];
  private readonly off: () => void;
  private readonly sleep: (ms: number) => Promise<void>;
  private ready: Promise<void>;

  constructor(private readonly options: TabOptions) {
    this.id = options.id;
    this.cdp = options.cdp;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.off = this.cdp.on((method, params) => this.event(method, params));
    this.ready = this.enable();
    this.ready.catch(() => undefined); // a tab closed while it starts: each step awaits ready and reports it
  }

  private async enable(): Promise<void> {
    await this.options.loaded;
    await Promise.all([this.cdp.send('Page.enable'), this.cdp.send('DOM.enable'), this.cdp.send('Accessibility.enable'), this.cdp.send('Network.enable', { maxPostDataSize: 0 })]);
    const tree = await this.cdp.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
    this.mainFrame = tree.frameTree.frame.id;
  }

  url(): string {
    return this.options.url();
  }

  title(): string {
    return this.options.title();
  }

  /** The dialogs the page opened since the last answer, as the agent is told of them. */
  takeDialogs(): string[] {
    return this.dialogs.splice(0);
  }

  close(): void {
    this.off();
    this.cdp.detach();
  }

  private event(method: string, params: Record<string, unknown>): void {
    if (method === 'Page.frameNavigated') {
      const frame = params.frame as { id: string; parentId?: string } | undefined;
      if (frame && !frame.parentId) {
        this.mainFrame = frame.id;
        this.refs.clear();
        this.nodes.clear();
        this.next = 1;
        this.navigations += 1;
      }
      if (frame) this.worlds.delete(frame.id);
    } else if (method === 'Page.loadEventFired') {
      this.loads += 1;
    } else if (method === 'Network.responseReceived') {
      const type = params.type;
      const response = params.response as { status?: number } | undefined;
      if (type === 'Document' && params.frameId === this.mainFrame && typeof response?.status === 'number') this.status = response.status;
    } else if (method === 'Runtime.executionContextsCleared') {
      this.worlds.clear();
    } else if (method === 'Page.javascriptDialogOpening') {
      void this.dialog(params);
    }
  }

  private async dialog(params: Record<string, unknown>): Promise<void> {
    const kind = String(params.type ?? 'alert');
    const message = String(params.message ?? '').slice(0, 300);
    let answer: { accept: boolean; text?: string };
    if (this.options.personHasIt()) {
      const theirs = await this.options.askPerson(kind, message, String(params.defaultPrompt ?? ''));
      if (theirs === null) return; // the browser asks them
      answer = theirs;
    } else {
      // While the agent drives: an alert is closed, a question (confirm, prompt) is answered no, and leaving a page
      // with unsaved changes is allowed, since the agent asked to go. The agent is told what it said.
      answer = { accept: kind === 'alert' || kind === 'beforeunload' };
      if (this.dialogs.length < MAX_DIALOGS) this.dialogs.push(`${kind}: ${message}${kind === 'confirm' || kind === 'prompt' ? ' (answered no)' : ''}`);
    }
    await this.cdp.send('Page.handleJavaScriptDialog', { accept: answer.accept, ...(answer.text !== undefined ? { promptText: answer.text } : {}) }).catch(() => undefined);
  }

  // ------------------------------------------------------------ navigation

  /** Loads `url` in this tab and waits for it. The window's network rules decide whether it may. */
  async navigate(url: string, timeoutMs: number): Promise<{ status: number }> {
    await this.ready;
    this.status = 0;
    const loads = this.loads;
    const result = await this.cdp.send<{ errorText?: string }>('Page.navigate', { url });
    if (result.errorText) {
      if (/BLOCKED_BY_CLIENT/.test(result.errorText)) throw new TabError('blocked', '');
      if (!/ERR_ABORTED/.test(result.errorText)) throw new TabError('failed', `the page did not load (${result.errorText})`);
    }
    await this.until(() => this.loads > loads, timeoutMs);
    return { status: this.status };
  }

  async history(direction: 'back' | 'forward' | 'reload', timeoutMs: number): Promise<void> {
    await this.ready;
    const loads = this.loads;
    if (direction === 'reload') {
      await this.cdp.send('Page.reload', {});
    } else {
      const h = await this.cdp.send<{ currentIndex: number; entries: Array<{ id: number }> }>('Page.getNavigationHistory');
      const entry = h.entries[h.currentIndex + (direction === 'back' ? -1 : 1)];
      if (!entry) throw new TabError('failed', direction === 'back' ? 'there is no page to go back to' : 'there is no page to go forward to');
      await this.cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id });
    }
    await this.until(() => this.loads > loads, timeoutMs);
  }

  /** Resolves when `done()` holds, or after `ms` (a page that never finishes loading is still a page). */
  private async until(done: () => boolean, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (!done()) {
      if (Date.now() >= end) return false;
      await this.sleep(100);
    }
    return true;
  }

  // ------------------------------------------------------------ reading

  private refFor(backendNodeId: number, frameId: string): string {
    const known = this.refs.get(backendNodeId);
    if (known) return known;
    const ref = `e${this.next++}`;
    this.refs.set(backendNodeId, ref);
    this.nodes.set(ref, { backendNodeId, frameId });
    return ref;
  }

  async snapshot(maxChars: number, filter: string | null): Promise<{ text: string; elements: number; truncated: boolean; note: string | null }> {
    await this.ready;
    const passwords = await this.passwordFields();
    const tree = await this.cdp.send<{ frameTree: FrameTree }>('Page.getFrameTree');
    const main = tree.frameTree;
    const origin = originOf(main.frame.url);
    const sameOrigin: FrameTree[] = [];
    let otherSites = 0;
    const walk = (t: FrameTree): void => {
      for (const c of t.childFrames ?? []) {
        if (originOf(c.frame.url) === origin) sameOrigin.push(c);
        else if (/^https?:/.test(c.frame.url)) otherSites += 1;
        walk(c);
      }
    };
    walk(main);
    const parts: string[] = [];
    let elements = 0;
    let truncated = false;
    let left = maxChars;
    for (const frame of [main, ...sameOrigin]) {
      if (left < 50) {
        truncated = true;
        break;
      }
      let nodes: AXNode[];
      try {
        nodes = (await this.cdp.send<{ nodes: AXNode[] }>('Accessibility.getFullAXTree', frame === main ? {} : { frameId: frame.frame.id })).nodes;
      } catch {
        continue; // a frame that went away
      }
      const head = frame === main ? '' : `frame ${JSON.stringify(frame.frame.url.slice(0, 200))}:\n`;
      const out = outline(nodes, { refFor: (id) => this.refFor(id, frame.frame.id), passwords, maxChars: left - head.length, filter }, frame.frame.url);
      if (out.text) {
        parts.push(head + (head ? out.text.replace(/^/gm, '  ') : out.text));
        left -= head.length + out.text.length + 1;
      }
      elements += out.elements;
      truncated ||= out.truncated;
    }
    const notes = [];
    if (truncated) notes.push('The page has more than fits here: browser.scroll then snapshot again, browser.find, or browser.read for its text.');
    if (otherSites) notes.push(`${otherSites} frame${otherSites === 1 ? '' : 's'} from other sites ${otherSites === 1 ? 'is' : 'are'} not read.`);
    return { text: parts.join('\n'), elements, truncated, note: notes.join(' ') || null };
  }

  /** The DOM nodes of password fields in the page, never shown with a value and never typed into. */
  private async passwordFields(): Promise<Set<number>> {
    const out = new Set<number>();
    try {
      const doc = await this.cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 });
      const found = await this.cdp.send<{ nodeIds: number[] }>('DOM.querySelectorAll', { nodeId: doc.root.nodeId, selector: 'input[type=password i]' });
      for (const nodeId of found.nodeIds.slice(0, 50)) {
        const d = await this.cdp.send<{ node: { backendNodeId: number } }>('DOM.describeNode', { nodeId });
        out.add(d.node.backendNodeId);
      }
    } catch {
      // the page changed while it was read: no field is marked, and typing is still checked by its facts
    }
    return out;
  }

  private async world(frameId: string): Promise<number> {
    const known = this.worlds.get(frameId);
    if (known !== undefined) return known;
    const made = await this.cdp.send<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId, worldName: WORLD_NAME, grantUniveralAccess: false });
    this.worlds.set(frameId, made.executionContextId);
    return made.executionContextId;
  }

  /** The element behind a ref, as an object in this tab's isolated world. */
  private async resolve(ref: string): Promise<{ objectId: string; node: RefNode }> {
    await this.ready;
    const node = this.nodes.get(ref);
    if (!node) throw new TabError('not_found', `${ref} is not on this page: take a new snapshot`);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const contextId = await this.world(node.frameId);
        const r = await this.cdp.send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: node.backendNodeId, executionContextId: contextId });
        if (!r.object.objectId) break;
        return { objectId: r.object.objectId, node };
      } catch (error) {
        this.worlds.delete(node.frameId); // a stale world: make it again once
        if (attempt === 1) throw new TabError('not_found', `${ref} is not on the page any more: take a new snapshot (${error instanceof Error ? error.message : ''})`.slice(0, 300));
      }
    }
    throw new TabError('not_found', `${ref} is not on the page any more: take a new snapshot`);
  }

  private async call<T>(objectId: string, fn: string, args: unknown[] = []): Promise<T> {
    const r = await this.cdp.send<{ result: { value?: unknown }; exceptionDetails?: { text?: string } }>('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: fn,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: false,
    });
    if (r.exceptionDetails) throw new TabError('failed', `the page refused: ${r.exceptionDetails.text ?? 'an error'}`);
    return r.result.value as T;
  }

  /** The facts of an element (ref), or of the element that has the keyboard (null). */
  async inspect(ref: string | null): Promise<ElementFacts | null> {
    await this.ready;
    let target: { objectId: string; backendNodeId: number; ref: string | null };
    if (ref) {
      const { objectId, node } = await this.resolve(ref);
      target = { objectId, backendNodeId: node.backendNodeId, ref };
    } else {
      const focused = await this.focused();
      if (!focused) return null;
      target = focused;
    }
    const raw = await this.call<Record<string, unknown> | null>(target.objectId, FACTS);
    if (!raw || raw.connected === false) throw new TabError('not_found', `${ref ?? 'the focused element'} is not on the page any more: take a new snapshot`);
    let role: string | null = null;
    let name: string | null = null;
    try {
      const ax = await this.cdp.send<{ nodes: AXNode[] }>('Accessibility.getPartialAXTree', { backendNodeId: target.backendNodeId, fetchRelatives: false });
      const own = ax.nodes.find((n) => n.backendDOMNodeId === target.backendNodeId) ?? ax.nodes[0];
      role = typeof own?.role?.value === 'string' ? own.role.value : null;
      name = typeof own?.name?.value === 'string' && own.name.value ? own.name.value.slice(0, 300) : null;
    } catch {
      // no accessibility node: the facts still hold
    }
    const facts: Omit<ElementFacts, 'fingerprint'> = {
      ref: target.ref,
      tag: String(raw.tag ?? ''),
      role,
      name,
      input_type: (raw.input_type as string | null) ?? null,
      autocomplete: (raw.autocomplete as string | null) ?? null,
      field_name: (raw.field_name as string | null) ?? null,
      href: (raw.href as string | null) ?? null,
      editable: raw.editable === true,
      disabled: raw.disabled === true,
      checked: typeof raw.checked === 'boolean' ? raw.checked : null,
      submits: raw.submits === true,
      form: (raw.form as ElementFacts['form']) ?? null,
      multiline: raw.multiline === true,
      file_input: raw.file_input === true,
      multiple: raw.multiple === true,
      frame_url: String(raw.frame_url ?? ''),
    };
    return { ...facts, fingerprint: fingerprint(target.backendNodeId, facts) };
  }

  /** The element with the keyboard, in this page or a frame of the same site. */
  private async focused(): Promise<{ objectId: string; backendNodeId: number; ref: string } | null> {
    const contextId = await this.world(this.mainFrame);
    const r = await this.cdp.send<{ result: { objectId?: string; subtype?: string } }>('Runtime.evaluate', {
      expression: '(() => { let el = document.activeElement; while (el && el.contentDocument && el.contentDocument.activeElement) el = el.contentDocument.activeElement; return el && el !== document.body ? el : null; })()',
      contextId,
      returnByValue: false,
    });
    if (!r.result.objectId || r.result.subtype === 'null') return null;
    const d = await this.cdp.send<{ node: { backendNodeId: number } }>('DOM.describeNode', { objectId: r.result.objectId });
    return { objectId: r.result.objectId, backendNodeId: d.node.backendNodeId, ref: this.refFor(d.node.backendNodeId, this.mainFrame) };
  }

  async read(ref: string | null, maxChars: number): Promise<{ text: string; truncated: boolean }> {
    await this.ready;
    if (ref) {
      const { objectId } = await this.resolve(ref);
      return this.call(objectId, TEXT_OF, [maxChars]);
    }
    const contextId = await this.world(this.mainFrame);
    const r = await this.cdp.send<{ result: { objectId?: string } }>('Runtime.evaluate', { expression: 'document.body || document.documentElement', contextId });
    if (!r.result.objectId) return { text: '', truncated: false };
    return this.call(r.result.objectId, TEXT_OF, [maxChars]);
  }

  // ------------------------------------------------------------ acting

  /** Checks that the element is the one the engine judged (its fingerprint), before acting on it. */
  async expect(ref: string, fingerprintWanted: string | null): Promise<ElementFacts> {
    const facts = await this.inspect(ref);
    if (!facts) throw new TabError('not_found', `${ref} is not on the page any more: take a new snapshot`);
    if (fingerprintWanted && facts.fingerprint !== fingerprintWanted) {
      throw new TabError('changed', `${ref} is not the element that was checked any more (the page changed): take a new snapshot`);
    }
    return facts;
  }

  private async point(ref: string): Promise<Point> {
    const { objectId, node } = await this.resolve(ref);
    await this.cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: node.backendNodeId }).catch(() => undefined);
    let quads: number[][];
    try {
      quads = (await this.cdp.send<{ quads: number[][] }>('DOM.getContentQuads', { backendNodeId: node.backendNodeId })).quads;
    } catch {
      throw new TabError('failed', `${ref} is not visible on the page`);
    }
    const quad = quads.find((q) => area(q) > 1);
    if (!quad) throw new TabError('failed', `${ref} is not visible on the page`);
    const p = { x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4, y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4 };
    const clear = await this.call<boolean>(objectId, HIT, [p.x, p.y]).catch(() => true);
    if (!clear) throw new TabError('failed', `${ref} is covered by something else on the page (a banner or a dialog?): deal with that first`);
    return p;
  }

  private async mouse(type: string, p: Point, extra: Record<string, unknown> = {}): Promise<void> {
    await this.cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...extra });
  }

  async click(ref: string, button: 'left' | 'right' | 'middle', count: number): Promise<void> {
    const p = await this.point(ref);
    await this.mouse('mouseMoved', p);
    for (let i = 1; i <= count; i += 1) {
      await this.mouse('mousePressed', p, { button, clickCount: i, buttons: button === 'left' ? 1 : button === 'right' ? 2 : 4 });
      await this.mouse('mouseReleased', p, { button, clickCount: i, buttons: 0 });
    }
  }

  async hover(ref: string): Promise<void> {
    await this.mouse('mouseMoved', await this.point(ref));
  }

  async scroll(ref: string | null, direction: 'up' | 'down' | 'left' | 'right', amount: number): Promise<void> {
    await this.ready;
    const metrics = await this.cdp.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>('Page.getLayoutMetrics');
    const { clientWidth: w, clientHeight: h } = metrics.cssLayoutViewport;
    const p = ref ? await this.point(ref) : { x: w / 2, y: h / 2 };
    const step = (direction === 'up' || direction === 'down' ? h : w) * 0.85 * amount;
    const deltaX = direction === 'left' ? -step : direction === 'right' ? step : 0;
    const deltaY = direction === 'up' ? -step : direction === 'down' ? step : 0;
    await this.mouse('mouseWheel', p, { deltaX, deltaY });
  }

  private async keys(keys: readonly string[]): Promise<void> {
    for (const event of keyEvents(planKeys(keys))) await this.cdp.send('Input.dispatchKeyEvent', event);
  }

  private async focus(ref: string): Promise<void> {
    const { node } = await this.resolve(ref);
    try {
      await this.cdp.send('DOM.focus', { backendNodeId: node.backendNodeId });
    } catch {
      await this.click(ref, 'left', 1); // some fields take the focus only from a click
    }
  }

  async type(ref: string, text: string, clear: boolean, submit: boolean): Promise<void> {
    const { objectId } = await this.resolve(ref);
    await this.focus(ref);
    if (clear) {
      await this.call(objectId, SELECT_ALL);
      if (!text) await this.keys(['Backspace']);
    }
    if (text) await this.cdp.send('Input.insertText', { text });
    if (submit) await this.keys(['Enter']);
  }

  async press(ref: string | null, keys: readonly string[]): Promise<void> {
    if (ref) await this.focus(ref);
    await this.keys(keys);
  }

  async select(ref: string, values: readonly string[]): Promise<void> {
    const { objectId } = await this.resolve(ref);
    const r = await this.call<{ ok?: boolean; error?: string; options?: string[] }>(objectId, CHOOSE, [values]);
    if (r.error === 'not_select') throw new TabError('failed', `${ref} is not a select box: click it, then click the option`);
    if (r.error === 'no_option') throw new TabError('failed', `${ref} has no option ${values.map((v) => JSON.stringify(v)).join(', ')}; it has ${(r.options ?? []).map((o) => JSON.stringify(o)).join(', ')}`.slice(0, 500));
  }

  async check(ref: string, checked: boolean): Promise<void> {
    const facts = await this.inspect(ref);
    if (facts?.checked === checked) return;
    await this.click(ref, 'left', 1);
  }

  async upload(ref: string, files: readonly string[]): Promise<void> {
    const { node } = await this.resolve(ref);
    await this.cdp.send('DOM.setFileInputFiles', { files: [...files], backendNodeId: node.backendNodeId });
  }

  /**
   * Runs one step and lets the page react: a short pause, or the page that loads because of it. Whether the tab
   * went to another page is part of the answer.
   */
  async step(work: () => Promise<void>): Promise<{ navigated: boolean }> {
    await this.ready;
    const navigations = this.navigations;
    const loads = this.loads;
    try {
      await work();
    } catch (error) {
      if (error instanceof CdpError) throw new TabError('failed', error.message.slice(0, 300));
      throw error;
    }
    await this.sleep(SETTLE_MS);
    if (this.navigations > navigations) await this.until(() => this.loads > loads, NAVIGATION_WAIT_MS);
    return { navigated: this.navigations > navigations };
  }

  async wait(what: { text?: string | null; ref?: string | null; url?: string | null; gone: boolean }, timeoutMs: number): Promise<boolean> {
    await this.ready;
    const present = async (): Promise<boolean> => {
      if (what.url) return this.url().startsWith(what.url);
      if (what.ref) {
        try {
          const facts = await this.inspect(what.ref);
          return facts !== null;
        } catch {
          return false;
        }
      }
      const text = what.text ?? '';
      try {
        const r = await this.read(null, 2_000_000);
        return r.text.toLowerCase().includes(text.toLowerCase());
      } catch {
        return false;
      }
    };
    const end = Date.now() + timeoutMs;
    for (;;) {
      if ((await present()) !== what.gone) return true;
      if (Date.now() >= end) return false;
      await this.sleep(250);
    }
  }

  async screenshot(fullPage: boolean, inline: { longest: number } | null): Promise<{ data: string; width: number; height: number }> {
    await this.ready;
    const metrics = await this.cdp.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number }; cssContentSize: { width: number; height: number } }>('Page.getLayoutMetrics');
    const width = Math.ceil(fullPage ? metrics.cssContentSize.width : metrics.cssLayoutViewport.clientWidth);
    const height = Math.min(16_384, Math.ceil(fullPage ? metrics.cssContentSize.height : metrics.cssLayoutViewport.clientHeight));
    const scale = inline ? Math.min(1, inline.longest / Math.max(width, height)) : 1;
    const shot = await this.cdp.send<{ data: string }>('Page.captureScreenshot', {
      format: inline ? 'jpeg' : 'png',
      ...(inline ? { quality: 80 } : {}),
      captureBeyondViewport: fullPage,
      clip: { x: 0, y: 0, width, height, scale },
    });
    return { data: shot.data, width: Math.round(width * scale), height: Math.round(height * scale) };
  }
}

interface FrameTree {
  frame: { id: string; url: string };
  childFrames?: FrameTree[];
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function area(q: number[]): number {
  if (q.length < 8) return 0;
  let s = 0;
  for (let i = 0; i < 4; i += 1) {
    const j = (i + 1) % 4;
    s += q[i * 2]! * q[j * 2 + 1]! - q[j * 2]! * q[i * 2 + 1]!;
  }
  return Math.abs(s) / 2;
}

/** What identifies an element for a step the person approved: the same node, the same kind of control, the same form. */
export function fingerprint(backendNodeId: number, facts: Omit<ElementFacts, 'fingerprint'>): string {
  const key = JSON.stringify([backendNodeId, facts.tag, facts.input_type, facts.role, facts.name, facts.form?.method ?? null, facts.form?.action ?? null, facts.frame_url, facts.file_input]);
  return createHash('sha256').update(key).digest('hex').slice(0, 32);
}
