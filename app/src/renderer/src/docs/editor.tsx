// The document editor (decision 0025): Plate bound to the live Yjs document with slate-yjs. The person's
// typing merges with a task's edits character by character; their undo (Ctrl+Z) takes back only their own
// edits (a Yjs undo manager that tracks the editor's own changes). Every top-level block keeps an id of
// its own, in AEL's form, which the document tools use; Enter makes a new one for the new block.
import { BlockquotePlugin, BoldPlugin, CodePlugin, H1Plugin, H2Plugin, H3Plugin, H4Plugin, H5Plugin, H6Plugin, HorizontalRulePlugin, ItalicPlugin, StrikethroughPlugin, UnderlinePlugin } from '@platejs/basic-nodes/react';
import { CodeBlockPlugin } from '@platejs/code-block/react';
import { IndentPlugin } from '@platejs/indent/react';
import { unwrapLink, upsertLink } from '@platejs/link';
import { LinkPlugin } from '@platejs/link/react';
import { someList, toggleList } from '@platejs/list';
import { ListPlugin } from '@platejs/list/react';
import { insertTable } from '@platejs/table';
import { TableCellHeaderPlugin, TableCellPlugin, TablePlugin, TableRowPlugin } from '@platejs/table/react';
import { withYHistory, withYjs, YjsEditor } from '@slate-yjs/core';
import { Bold, Code, Heading1, Heading2, Heading3, Italic, Link2, List, ListOrdered, ListTodo, Minus, Pilcrow, Quote, Redo2, SquareCode, Strikethrough, Table, Underline, Undo2, type LucideIcon } from 'lucide-react';
import { createPlatePlugin, Plate, PlateContent, useEditorRef, useEditorSelector, usePlateEditor } from 'platejs/react';
import { useEffect, useRef, useState } from 'react';
import type * as Y from 'yjs';
import type { DocPresence } from '../../../shared/docs';
import { Tooltip } from '../components/ui/tooltip';
import { t } from '../i18n';
import { cn } from '../lib/cn';
import { ImageElement, LinkElement, ListWrapper, SAFE_LINK, TableCellElement, TableElement, TableHeaderCellElement, TableRowElement } from './elements';
import './docs.css';

const TEXT_TYPES = ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote'];
const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
export const BLOCK_ID = /^b[0-9a-z]{6}$/;

/** A block id as the engine makes them: b and six letters or digits (ael.documents.model.new_id). */
export function newBlockId(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  // 252 is the largest multiple of 36 below 256: bytes above it are drawn again, so every character is as likely.
  let id = 'b';
  while (id.length < 7) {
    for (const byte of random(8)) if (byte < 252 && id.length < 7) id += ALPHABET[byte % 36];
  }
  return id;
}

const ImagePlugin = createPlatePlugin({ key: 'img', node: { isElement: true, isVoid: true, component: ImageElement } });

function plugins(root: Y.XmlText) {
  return [
    H1Plugin,
    H2Plugin,
    H3Plugin,
    H4Plugin,
    H5Plugin,
    H6Plugin,
    BlockquotePlugin,
    HorizontalRulePlugin,
    BoldPlugin,
    ItalicPlugin,
    UnderlinePlugin,
    StrikethroughPlugin,
    CodePlugin,
    CodeBlockPlugin,
    IndentPlugin.configure({ inject: { targetPlugins: TEXT_TYPES } }),
    ListPlugin.configure({ inject: { targetPlugins: TEXT_TYPES }, render: { belowNodes: ListWrapper } }),
    LinkPlugin.withComponent(LinkElement),
    TablePlugin.withComponent(TableElement),
    TableRowPlugin.withComponent(TableRowElement),
    TableCellPlugin.withComponent(TableCellElement),
    TableCellHeaderPlugin.withComponent(TableHeaderCellElement),
    ImagePlugin,
    // As @platejs/yjs binds Plate to Yjs, without its network providers: the engine is the only peer.
    createPlatePlugin({
      key: 'aelYjs',
      extendEditor: ({ editor }) => withYHistory(withYjs(editor as never, root, { autoConnect: false })) as never,
    }),
  ];
}

type BlockType = 'p' | 'h1' | 'h2' | 'h3' | 'blockquote' | 'code_block';

function ToolButton({ label, icon: Icon, active, onClick, disabled }: { label: string; icon: LucideIcon; active?: boolean; onClick(): void; disabled?: boolean }): React.JSX.Element {
  return (
    <Tooltip content={label}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={active === undefined ? undefined : active}
        disabled={disabled}
        // Keep the editor's selection: the button acts on it.
        onMouseDown={(e) => e.preventDefault()}
        onClick={onClick}
        className="grid size-7 shrink-0 place-items-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50 aria-pressed:bg-active aria-pressed:text-fg"
      >
        <Icon aria-hidden="true" className="size-4" />
      </button>
    </Tooltip>
  );
}

function LinkForm({ onClose }: { onClose(): void }): React.JSX.Element {
  const editor = useEditorRef();
  const [url, setUrl] = useState('');
  const ok = SAFE_LINK.test(url.trim());
  return (
    <form
      className="flex items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok) return;
        upsertLink(editor, { url: url.trim() });
        onClose();
        editor.tf.focus();
      }}
    >
      <input
        autoFocus
        aria-label={t('docs.link.address')}
        placeholder="https://"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
        className="h-7 w-64 rounded-md border border-control-line bg-canvas px-2 text-sm focus-visible:border-focus focus-visible:outline-1"
      />
      <button type="submit" disabled={!ok} className="h-7 rounded-md px-2 text-sm text-accent-text hover:bg-hover disabled:opacity-50">
        {t('docs.link.add')}
      </button>
      <button type="button" onClick={onClose} className="h-7 rounded-md px-2 text-sm text-fg-muted hover:bg-hover">
        {t('action.cancel')}
      </button>
    </form>
  );
}

function Toolbar({ readOnly }: { readOnly: boolean }): React.JSX.Element {
  const editor = useEditorRef();
  const [linking, setLinking] = useState(false);
  const type = useEditorSelector((e) => (e.api.block()?.[0]?.type as string | undefined) ?? 'p', []);
  const marks = useEditorSelector((e) => (e.api.marks() ?? {}) as Record<string, unknown>, []);
  const inLink = useEditorSelector((e) => !!e.api.some({ match: { type: 'a' } }), []);
  const list = useEditorSelector((e) => (someList(e, ['disc']) ? 'disc' : someList(e, ['decimal']) ? 'decimal' : someList(e, ['todo']) ? 'todo' : null), []);
  const block = (next: BlockType) => () => {
    editor.tf.toggleBlock(next);
    editor.tf.focus();
  };
  const mark = (key: string) => () => {
    editor.tf.toggleMark(key);
    editor.tf.focus();
  };
  const listOf = (listStyleType: 'disc' | 'decimal' | 'todo') => () => {
    toggleList(editor, { listStyleType });
    editor.tf.focus();
  };
  if (linking) {
    return (
      <div role="toolbar" aria-label={t('docs.toolbar')} className="flex h-10 shrink-0 items-center gap-1 border-b border-line px-3">
        <LinkForm onClose={() => setLinking(false)} />
      </div>
    );
  }
  return (
    <div role="toolbar" aria-label={t('docs.toolbar')} className={cn('flex min-h-10 shrink-0 flex-wrap items-center gap-0.5 border-b border-line px-3 py-1.5', readOnly && 'pointer-events-none opacity-50')}>
      <ToolButton label={t('docs.tool.undo')} icon={Undo2} onClick={() => editor.tf.undo()} />
      <ToolButton label={t('docs.tool.redo')} icon={Redo2} onClick={() => editor.tf.redo()} />
      <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-line" />
      <ToolButton label={t('docs.tool.paragraph')} icon={Pilcrow} active={type === 'p' && !list} onClick={block('p')} />
      <ToolButton label={t('docs.tool.h1')} icon={Heading1} active={type === 'h1'} onClick={block('h1')} />
      <ToolButton label={t('docs.tool.h2')} icon={Heading2} active={type === 'h2'} onClick={block('h2')} />
      <ToolButton label={t('docs.tool.h3')} icon={Heading3} active={type === 'h3'} onClick={block('h3')} />
      <ToolButton label={t('docs.tool.quote')} icon={Quote} active={type === 'blockquote'} onClick={block('blockquote')} />
      <ToolButton label={t('docs.tool.codeBlock')} icon={SquareCode} active={type === 'code_block' || type === 'code_line'} onClick={block('code_block')} />
      <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-line" />
      <ToolButton label={t('docs.tool.bold')} icon={Bold} active={!!marks.bold} onClick={mark('bold')} />
      <ToolButton label={t('docs.tool.italic')} icon={Italic} active={!!marks.italic} onClick={mark('italic')} />
      <ToolButton label={t('docs.tool.underline')} icon={Underline} active={!!marks.underline} onClick={mark('underline')} />
      <ToolButton label={t('docs.tool.strikethrough')} icon={Strikethrough} active={!!marks.strikethrough} onClick={mark('strikethrough')} />
      <ToolButton label={t('docs.tool.code')} icon={Code} active={!!marks.code} onClick={mark('code')} />
      <ToolButton
        label={inLink ? t('docs.tool.unlink') : t('docs.tool.link')}
        icon={Link2}
        active={inLink}
        onClick={() => (inLink ? unwrapLink(editor) : setLinking(true))}
      />
      <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-line" />
      <ToolButton label={t('docs.tool.bullets')} icon={List} active={list === 'disc'} onClick={listOf('disc')} />
      <ToolButton label={t('docs.tool.numbers')} icon={ListOrdered} active={list === 'decimal'} onClick={listOf('decimal')} />
      <ToolButton label={t('docs.tool.todo')} icon={ListTodo} active={list === 'todo'} onClick={listOf('todo')} />
      <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-line" />
      <ToolButton
        label={t('docs.tool.table')}
        icon={Table}
        onClick={() => {
          insertTable(editor, { rowCount: 3, colCount: 3, header: true }, { select: true });
          editor.tf.focus();
        }}
      />
      <ToolButton
        label={t('docs.tool.rule')}
        icon={Minus}
        onClick={() => {
          editor.tf.insertNodes([
            { type: 'hr', children: [{ text: '' }] },
            { type: 'p', children: [{ text: '' }] },
          ]);
          editor.tf.focus();
        }}
      />
    </div>
  );
}

/**
 * Marks the blocks tasks are writing in (data-ael-writing, styled in docs.css: the app's CSP allows no
 * inline style sheets) and, when `follow` is on, keeps the newest one in view.
 */
function usePresenceMarks(container: React.RefObject<HTMLElement | null>, presence: DocPresence[], follow: boolean, label: string): void {
  const blocks = presence.map((p) => p.block).filter((b) => BLOCK_ID.test(b));
  const key = blocks.join(',');
  const last = useRef<string | null>(null);
  useEffect(() => {
    const root = container.current;
    if (!root) return;
    const wanted = new Set(key ? key.split(',') : []);
    const apply = (): void => {
      for (const el of root.querySelectorAll<HTMLElement>('[data-ael-writing]')) {
        if (!wanted.has(el.dataset.blockId ?? '')) delete el.dataset.aelWriting;
      }
      for (const block of wanted) {
        const el = root.querySelector<HTMLElement>(`[data-block-id="${block}"]`);
        if (el && el.dataset.aelWriting !== label) el.dataset.aelWriting = label;
      }
    };
    apply();
    // React and Slate may replace a block's element as it changes: mark it again.
    const observer = new MutationObserver(apply);
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      for (const el of root.querySelectorAll<HTMLElement>('[data-ael-writing]')) delete el.dataset.aelWriting;
    };
  }, [container, key, label]);
  useEffect(() => {
    const newest = key ? key.split(',').at(-1)! : null;
    if (!follow || !newest || newest === last.current) return;
    last.current = newest;
    container.current?.querySelector(`[data-block-id="${newest}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [container, key, follow]);
}

export function DocEditor({
  root,
  presence,
  follow,
  readOnly,
  onSelectBlock,
}: {
  root: Y.XmlText;
  presence: DocPresence[];
  follow: boolean;
  readOnly: boolean;
  /** The top-level block the cursor is in (for a comment), or null. */
  onSelectBlock?(block: string | null): void;
}): React.JSX.Element {
  const editor = usePlateEditor(
    {
      plugins: plugins(root),
      skipInitialization: true,
      nodeId: { idCreator: () => newBlockId(), filter: ([, path]) => path.length === 1 },
    },
    [root],
  );
  const [ready, setReady] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    YjsEditor.connect(editor as never);
    editor.tf.init({ value: null, shouldNormalizeEditor: false, autoSelect: false });
    setReady(true);
    return () => {
      YjsEditor.disconnect(editor as never);
      setReady(false);
    };
  }, [editor]);
  usePresenceMarks(container, presence, follow, t('docs.writing'));
  return (
    <Plate
      editor={editor}
      readOnly={readOnly}
      onSelectionChange={({ selection }) => {
        const index = selection?.anchor.path[0];
        const node = index === undefined ? undefined : editor.children[index];
        onSelectBlock?.(typeof node?.id === 'string' ? node.id : null);
      }}
    >
      <div className="flex h-full min-h-0 flex-col">
        <Toolbar readOnly={readOnly} />
        <div ref={container} className="min-h-0 flex-1 overflow-auto">
          {ready && (
            <PlateContent
              data-testid="doc-editor"
              aria-label={t('docs.editorLabel')}
              // Already in the tab order (contenteditable); said outright so checkers see the scroll area is reachable.
              tabIndex={0}
              className="ael-doc mx-auto min-h-full max-w-3xl px-10 py-8 outline-none"
              spellCheck
            />
          )}
        </div>
      </div>
    </Plate>
  );
}
