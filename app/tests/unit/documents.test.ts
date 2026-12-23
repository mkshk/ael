import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EditorDocuments, EditorError, MAX_DOCUMENTS, MAX_FILE_BYTES, NEW_WORKFLOW, type Dialogs, workflowName } from '../../src/main/editor/documents';
import { invokeContract } from '../../src/shared/ipc';

let root: string;
let store: string;
let files: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-docs-'));
  store = path.join(root, 'data', 'editor');
  files = path.join(root, 'files');
  fs.mkdirSync(files);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** Dialogs that answer from a queue, as the person would; null is Cancel. */
function dialogs(...answers: (string | null)[]): Dialogs & { asked: unknown[][] } {
  const asked: unknown[][] = [];
  const next = (...args: unknown[]) => {
    asked.push(args);
    return Promise.resolve(answers.shift() ?? null);
  };
  return { asked, openFile: () => next('open'), saveFile: (name, folder) => next('save', name, folder), chooseFolder: (start) => next('folder', start) };
}

const write = (name: string, data: string | Buffer) => {
  const file = path.join(files, name);
  fs.writeFileSync(file, data);
  return file;
};

const code = async (work: () => unknown) => {
  try {
    await work();
  } catch (error) {
    if (error instanceof EditorError) return error.code;
    throw error;
  }
  return 'no error';
};

const contract = invokeContract['editor:read'].result;

describe('editor documents', () => {
  it('opens a new untitled document with a working workflow, kept as a draft', () => {
    const docs = new EditorDocuments(store);
    const { document, source } = docs.create();
    expect(source).toBe(NEW_WORKFLOW);
    expect(document).toMatchObject({ name: 'Untitled 1', untitled: true, dirty: true, missing: false, workdirChosen: false });
    expect(document.folder).toBeUndefined();
    expect(document.workdir).toBeUndefined();
    expect(docs.create().document.name).toBe('Untitled 2');
    expect(contract.parse({ ok: true, value: { document, source } })).toBeTruthy();
  });

  it('opens a file the person chose, once', async () => {
    const file = write('triage.ael', 'workflow triage {}\n');
    const docs = new EditorDocuments(store);
    const opened = await docs.open(dialogs(file));
    expect(opened!.source).toBe('workflow triage {}\n');
    expect(opened!.document).toMatchObject({ name: 'triage.ael', folder: files, workdir: files, untitled: false, dirty: false });
    const again = await docs.open(dialogs(path.join(files, '.', 'triage.ael')));
    expect(again!.document.id).toBe(opened!.document.id);
    expect(docs.list()).toHaveLength(1);
    expect(await docs.open(dialogs(null))).toBeNull();
  });

  it('keeps drafts apart from the file until saved', async () => {
    const file = write('a.ael', 'workflow a {}\n');
    const docs = new EditorDocuments(store);
    const { document } = (await docs.open(dialogs(file)))!;
    expect(docs.draft(document.id, 'workflow a { }\n').dirty).toBe(true);
    expect(docs.read(document.id).source).toBe('workflow a { }\n');
    expect(fs.readFileSync(file, 'utf8')).toBe('workflow a {}\n');
    // Typing back to the saved text is not a change.
    expect(docs.draft(document.id, 'workflow a {}\n').dirty).toBe(false);
    docs.draft(document.id, 'workflow a { step s {} }\n');
    const saved = await docs.save(document.id, 'workflow a { step s {} }\n', dialogs());
    expect(saved!.dirty).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('workflow a { step s {} }\n');
  });

  it('keeps a file\'s Windows line endings and drops a byte-order mark when reading', async () => {
    const file = write('crlf.ael', '\uFEFFworkflow w {\r\n}\r\n');
    const docs = new EditorDocuments(store);
    const { document, source } = (await docs.open(dialogs(file)))!;
    expect(source).toBe('workflow w {\n}\n');
    await docs.save(document.id, 'workflow w {\n  // note\n}\n', dialogs());
    expect(fs.readFileSync(file, 'utf8')).toBe('workflow w {\r\n  // note\r\n}\r\n');
  });

  it('asks where to save an untitled document, suggesting the workflow\'s name', async () => {
    const docs = new EditorDocuments(store);
    const { document } = docs.create('workflow triage_invoices {}\n');
    const target = path.join(files, 'mine.ael');
    const ask = dialogs(null, target);
    expect(await docs.save(document.id, 'workflow triage_invoices {}\n', ask)).toBeNull();
    expect(docs.list()[0]!.dirty).toBe(true); // cancelled: the draft stays
    const saved = await docs.save(document.id, 'workflow triage_invoices {}\n', ask);
    expect(ask.asked).toEqual([
      ['save', 'triage_invoices.ael', undefined],
      ['save', 'triage_invoices.ael', undefined],
    ]);
    expect(saved).toMatchObject({ name: 'mine.ael', untitled: false, dirty: false, folder: files });
    expect(fs.readFileSync(target, 'utf8')).toBe('workflow triage_invoices {}\n');
  });

  it('suggests the file\'s own name and folder for Save as', async () => {
    const file = write('a.ael', 'workflow a {}\n');
    const docs = new EditorDocuments(store);
    const { document } = (await docs.open(dialogs(file)))!;
    const ask = dialogs(path.join(files, 'b.ael'));
    const saved = await docs.saveAs(document.id, 'workflow a {}\n', ask);
    expect(ask.asked).toEqual([['save', 'a.ael', files]]);
    expect(saved!.name).toBe('b.ael');
    expect(fs.existsSync(path.join(files, 'b.ael'))).toBe(true);
  });

  it('keeps the draft when the save fails', async () => {
    const docs = new EditorDocuments(store);
    const { document } = docs.create('workflow w {}\n');
    const nowhere = path.join(files, 'no-such-folder', 'w.ael');
    expect(await code(() => docs.save(document.id, 'workflow w {}\n', dialogs(nowhere)))).toBe('io_error');
    expect(docs.read(document.id).source).toBe('workflow w {}\n');
    expect(docs.list()[0]).toMatchObject({ untitled: true, dirty: true });
  });

  it('refuses files that are not UTF-8 text or are too large', async () => {
    const docs = new EditorDocuments(store);
    expect(await code(() => docs.open(dialogs(write('bin.ael', Buffer.from([0xff, 0xfe, 0x00, 0xc3])))))).toBe('not_text');
    expect(await code(() => docs.open(dialogs(write('big.ael', Buffer.alloc(MAX_FILE_BYTES + 1, 0x20)))))).toBe('too_large');
    expect(await code(() => docs.open(dialogs(files)))).toBe('io_error');
    expect(docs.list()).toEqual([]);
  });

  it('marks a document whose file went away, keeping its draft', async () => {
    const file = write('gone.ael', 'workflow g {}\n');
    const docs = new EditorDocuments(store);
    const { document } = (await docs.open(dialogs(file)))!;
    fs.rmSync(file);
    expect(docs.read(document.id)).toMatchObject({ source: '', document: { missing: true } });
    docs.draft(document.id, 'workflow g { }\n');
    expect(docs.read(document.id)).toMatchObject({ source: 'workflow g { }\n', document: { missing: true, dirty: true } });
  });

  it('remembers open documents and drafts across restarts', async () => {
    const file = write('a.ael', 'workflow a {}\n');
    const first = new EditorDocuments(store);
    const opened = (await first.open(dialogs(file)))!.document;
    first.draft(opened.id, 'workflow a { }\n');
    const untitled = first.create('workflow u {}\n').document;
    const second = new EditorDocuments(store);
    expect(second.list().map((d) => [d.id, d.name, d.dirty])).toEqual([
      [opened.id, 'a.ael', true],
      [untitled.id, 'Untitled 1', true],
    ]);
    expect(second.read(untitled.id).source).toBe('workflow u {}\n');
  });

  it('keeps its files private to the person', async () => {
    if (process.platform === 'win32') return;
    const docs = new EditorDocuments(store);
    const { document } = docs.create();
    expect(fs.statSync(store).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(store, 'documents.json')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(store, 'drafts', `${document.id}.ael`)).mode & 0o777).toBe(0o600);
  });

  it('sets an unreadable document list aside instead of overwriting it', () => {
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'documents.json'), '{"version": 2}');
    const warnings: string[] = [];
    const docs = new EditorDocuments(store, (level, message) => level === 'warn' && warnings.push(message));
    expect(docs.list()).toEqual([]);
    expect(fs.readFileSync(path.join(store, 'documents.json.unreadable'), 'utf8')).toBe('{"version": 2}');
    expect(warnings).toHaveLength(1);
  });

  it('refuses a stored path that is not a document record', () => {
    fs.mkdirSync(store, { recursive: true });
    const record = { id: 'd0123456789ab', path: '/etc/passwd', eol: '\n', extra: true };
    fs.writeFileSync(path.join(store, 'documents.json'), JSON.stringify({ version: 1, documents: [record] }));
    expect(new EditorDocuments(store).list()).toEqual([]);
  });

  it('closes a document and forgets its draft', () => {
    const docs = new EditorDocuments(store);
    const { document } = docs.create();
    docs.close(document.id);
    expect(docs.list()).toEqual([]);
    expect(fs.existsSync(path.join(store, 'drafts', `${document.id}.ael`))).toBe(false);
    expect(() => docs.read(document.id)).toThrow(EditorError);
  });

  it('answers not_found for an id it never gave out', async () => {
    const docs = new EditorDocuments(store);
    expect(await code(() => docs.read('d000000000000'))).toBe('not_found');
    expect(await code(() => docs.draft('d000000000000', 'x'))).toBe('not_found');
    expect(await code(() => docs.workdirFor('d000000000000'))).toBe('not_found');
  });

  it('limits how many documents are open and how large a draft is', async () => {
    const docs = new EditorDocuments(store);
    for (let i = 0; i < MAX_DOCUMENTS; i++) docs.create('');
    expect(await code(() => docs.create())).toBe('too_many');
    const first = docs.list()[0]!;
    expect(await code(() => docs.draft(first.id, 'x'.repeat(1_000_001)))).toBe('too_large');
  });

  it('runs in the file\'s folder unless the person chose another', async () => {
    const file = write('a.ael', 'workflow a {}\n');
    const work = fs.mkdtempSync(path.join(root, 'work-'));
    const docs = new EditorDocuments(store);
    const { document } = (await docs.open(dialogs(file)))!;
    const untitled = docs.create().document;
    expect(docs.workdirFor(document.id)).toBe(files);
    expect(docs.workdirFor(untitled.id)).toBeUndefined();
    const ask = dialogs(null, work);
    expect(await docs.chooseWorkdir(document.id, ask)).toBeNull();
    expect(await docs.chooseWorkdir(document.id, ask)).toMatchObject({ workdir: work, workdirChosen: true });
    expect(ask.asked).toEqual([
      ['folder', files],
      ['folder', files],
    ]);
    expect(new EditorDocuments(store).workdirFor(document.id)).toBe(work);
    expect(docs.clearWorkdir(document.id)).toMatchObject({ workdir: files, workdirChosen: false });
  });

  it('finds the first workflow\'s name', () => {
    expect(workflowName('// x\nworkflow triage_invoices {\n')).toBe('triage_invoices');
    expect(workflowName('schema S {}\n  workflow w2 {}')).toBe('w2');
    expect(workflowName('// workflow none')).toBeNull();
  });
});
