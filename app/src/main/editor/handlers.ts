// The IPC handlers of the editor's documents (./documents.ts). Each answers an IpcResult, so
// the renderer gets a stable code ("not_found", "too_large", ...) with the message.
import type { Draft } from '../../shared/editor';
import type { IpcResult } from '../../shared/ipc';
import type { InvokeContext, SenderLike } from '../ipc';
import { EditorError, type Dialogs, type EditorDocuments } from './documents';

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof EditorError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

/**
 * `documents` gives the open profile's documents (each account has its own); `dialogsFor` shows
 * the native dialogs over the window that asked.
 */
export function editorHandlers(documents: () => EditorDocuments, dialogsFor: (sender: SenderLike) => Dialogs) {
  return {
    editorList: () => guard(() => documents().list()),
    editorNew: () => guard(() => documents().create()),
    editorOpen: ({ sender }: InvokeContext) => guard(() => documents().open(dialogsFor(sender))),
    editorRead: (_: InvokeContext, id: string) => guard(() => documents().read(id)),
    editorDraft: (_: InvokeContext, draft: Draft) => guard(() => documents().draft(draft.id, draft.source)),
    editorSave: ({ sender }: InvokeContext, draft: Draft) => guard(() => documents().save(draft.id, draft.source, dialogsFor(sender))),
    editorSaveAs: ({ sender }: InvokeContext, draft: Draft) =>
      guard(() => documents().saveAs(draft.id, draft.source, dialogsFor(sender))),
    editorClose: (_: InvokeContext, id: string) =>
      guard(() => {
        documents().close(id);
        return null;
      }),
    editorChooseWorkdir: ({ sender }: InvokeContext, id: string) => guard(() => documents().chooseWorkdir(id, dialogsFor(sender))),
    editorClearWorkdir: (_: InvokeContext, id: string) => guard(() => documents().clearWorkdir(id)),
  };
}
