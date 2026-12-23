// The documents the AEL editor has open (docs/desktop-app.md, "The editor").
//
// The renderer names a document only by its id; the paths are kept here. A path gets here
// only from a native dialog the person used (Open, Save as, or choosing a working folder),
// so script in the page can read and write only the files the person picked.
//
// Unsaved changes are drafts. The renderer sends one shortly after each pause in typing, and
// it is written to disk at once, so a crash or a forced quit loses at most that last moment
// (plan section 7.3). The list of open documents and the drafts live in <data>/editor/,
// owner-only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { MAX_SOURCE_CHARS, type DocumentContent, type EditorDocument } from '../../shared/editor';

/** A request the documents cannot carry out; `code` is stable for the renderer. */
export class EditorError extends Error {
  override name = 'EditorError';
  constructor(
    readonly code: 'not_found' | 'too_many' | 'too_large' | 'not_text' | 'io_error' | 'no_profile' | 'not_ael',
    message: string,
  ) {
    super(message);
  }
}

/** Native dialogs, shown by the main process over the person's window. Null when cancelled. */
export interface Dialogs {
  openFile(): Promise<string | null>;
  saveFile(suggestedName: string, folder?: string): Promise<string | null>;
  chooseFolder(start?: string): Promise<string | null>;
}

export const MAX_DOCUMENTS = 50;
/** Files above this are not opened (a workflow is text of a few kilobytes). */
export const MAX_FILE_BYTES = 1024 * 1024;

export const NEW_WORKFLOW = `// A new workflow. The editor checks it as you type; Dry run tries it on sample results.
workflow untitled {
  description: "Describe what this workflow does"

  input {
    name: String = "world"
  }

  output {
    greeting: String = "Hello, \${input.name}!"
  }
}
`;

const RecordSchema = z
  .object({
    id: z.string().regex(/^d[0-9a-f]{12}$/),
    /** Absolute; absent while untitled. */
    path: z.string().optional(),
    /** "Untitled N". */
    untitled: z.number().int().positive().optional(),
    /** Chosen working folder for real runs; absolute. */
    workdir: z.string().optional(),
    /** The file's line endings, kept on save. The editor works with \n. */
    eol: z.enum(['\n', '\r\n']),
  })
  .strict();
type DocRecord = z.infer<typeof RecordSchema>;

const StoreSchema = z.object({ version: z.literal(1), documents: z.array(RecordSchema).max(MAX_DOCUMENTS) }).strict();

export class EditorDocuments {
  private records: DocRecord[] = [];
  /** What each document's file held when last read or written, to tell drafts from saved text. */
  private readonly saved = new Map<string, string>();

  constructor(
    private readonly dir: string,
    private readonly log: (level: 'info' | 'warn', message: string) => void = () => {},
  ) {
    this.load();
  }

  list(): EditorDocument[] {
    return this.records.map((r) => this.view(r));
  }

  /** A new untitled document holding `source` (by default a small working workflow). */
  create(source: string = NEW_WORKFLOW): DocumentContent {
    this.ensureRoom();
    const untitled = Math.max(0, ...this.records.map((r) => r.untitled ?? 0)) + 1;
    const record: DocRecord = { id: newId(), untitled, eol: '\n' };
    this.records.push(record);
    this.writeDraft(record.id, source);
    this.persist();
    return { document: this.view(record), source };
  }

  /** Asks for a file and opens it; an already open file is returned as it is. */
  async open(dialogs: Dialogs): Promise<DocumentContent | null> {
    const chosen = await dialogs.openFile();
    if (!chosen) return null;
    return this.openFile(chosen);
  }

  /**
   * Opens a file the Workspace editor names ("Open in AEL"): only .ael files. An already open
   * file is returned as it is.
   */
  openPath(chosen: string): DocumentContent {
    if (path.extname(chosen).toLowerCase() !== '.ael') throw new EditorError('not_ael', 'Only .ael files open in the AEL editor.');
    return this.openFile(chosen);
  }

  private openFile(chosen: string): DocumentContent {
    const file = path.resolve(chosen);
    const existing = this.records.find((r) => r.path !== undefined && samePath(r.path, file));
    if (existing) return this.read(existing.id);
    this.ensureRoom();
    const raw = readSource(file);
    const record: DocRecord = { id: newId(), path: file, eol: raw.includes('\r\n') ? '\r\n' : '\n' };
    const source = normalize(raw);
    this.saved.set(record.id, source);
    this.records.push(record);
    this.persist();
    this.log('info', `opened ${path.basename(file)}`);
    return { document: this.view(record), source };
  }

  /** The document's text: its draft if it has one, else its file. */
  read(id: string): DocumentContent {
    const record = this.get(id);
    const draft = this.readDraft(id);
    if (draft !== null) return { document: this.view(record), source: draft };
    if (!record.path) return { document: this.view(record), source: '' };
    try {
      const source = normalize(readSource(record.path));
      this.saved.set(id, source);
      return { document: this.view(record), source };
    } catch (error) {
      if (error instanceof EditorError && error.code === 'io_error') return { document: this.view(record), source: '' };
      throw error;
    }
  }

  /** Keeps unsaved text. Text equal to the file's clears the draft. */
  draft(id: string, source: string): EditorDocument {
    const record = this.get(id);
    if (record.path && this.savedText(record) === source) this.removeDraft(id);
    else this.writeDraft(id, source);
    return this.view(record);
  }

  /** Writes the document's file; an untitled one asks where (Save as). */
  async save(id: string, source: string, dialogs: Dialogs): Promise<EditorDocument | null> {
    const record = this.get(id);
    if (!record.path) return this.saveAs(id, source, dialogs);
    this.writeFile(record, record.path, source);
    return this.view(record);
  }

  async saveAs(id: string, source: string, dialogs: Dialogs): Promise<EditorDocument | null> {
    const record = this.get(id);
    const suggested = record.path ? path.basename(record.path) : `${workflowName(source) ?? 'untitled'}.ael`;
    const chosen = await dialogs.saveFile(suggested, record.path ? path.dirname(record.path) : undefined);
    if (!chosen) return null;
    const file = path.resolve(chosen);
    this.writeFile(record, file, source);
    record.path = file;
    delete record.untitled;
    this.persist();
    return this.view(record);
  }

  /** Forgets the document and its draft. The renderer asks the person first if it was dirty. */
  close(id: string): void {
    this.get(id);
    this.removeDraft(id);
    this.saved.delete(id);
    this.records = this.records.filter((r) => r.id !== id);
    this.persist();
  }

  async chooseWorkdir(id: string, dialogs: Dialogs): Promise<EditorDocument | null> {
    const record = this.get(id);
    const chosen = await dialogs.chooseFolder(this.workdirFor(id));
    if (!chosen) return null;
    record.workdir = path.resolve(chosen);
    this.persist();
    return this.view(record);
  }

  /** Real runs go back to the file's folder. */
  clearWorkdir(id: string): EditorDocument {
    const record = this.get(id);
    delete record.workdir;
    this.persist();
    return this.view(record);
  }

  /** Where a real run of this document works: the chosen folder, else the file's. */
  workdirFor(id: string): string | undefined {
    const record = this.get(id);
    return record.workdir ?? (record.path ? path.dirname(record.path) : undefined);
  }

  // -- internals -------------------------------------------------------------

  private get(id: string): DocRecord {
    const record = this.records.find((r) => r.id === id);
    if (!record) throw new EditorError('not_found', 'That document is not open any more.');
    return record;
  }

  private view(record: DocRecord): EditorDocument {
    const doc: EditorDocument = {
      id: record.id,
      name: record.path ? path.basename(record.path) : `Untitled ${record.untitled ?? 1}`,
      untitled: !record.path,
      dirty: fs.existsSync(this.draftFile(record.id)),
      missing: record.path !== undefined && !isFile(record.path),
      workdirChosen: record.workdir !== undefined,
    };
    if (record.path) doc.folder = path.dirname(record.path);
    const workdir = record.workdir ?? (record.path ? path.dirname(record.path) : undefined);
    if (workdir) doc.workdir = workdir;
    return doc;
  }

  private ensureRoom(): void {
    if (this.records.length >= MAX_DOCUMENTS) {
      throw new EditorError('too_many', `At most ${MAX_DOCUMENTS} documents can be open. Close one first.`);
    }
  }

  private savedText(record: DocRecord): string | null {
    const cached = this.saved.get(record.id);
    if (cached !== undefined) return cached;
    try {
      const text = normalize(readSource(record.path!));
      this.saved.set(record.id, text);
      return text;
    } catch {
      return null;
    }
  }

  private writeFile(record: DocRecord, file: string, source: string): void {
    if (source.length > MAX_SOURCE_CHARS) throw new EditorError('too_large', 'The workflow is too large to save.');
    try {
      fs.writeFileSync(file, record.eol === '\r\n' ? source.replace(/\n/g, '\r\n') : source, 'utf8');
    } catch (error) {
      throw new EditorError('io_error', `Could not save ${path.basename(file)}: ${reason(error)}.`);
    }
    this.saved.set(record.id, source);
    // The draft goes only once the file is written, so a failed save loses nothing.
    this.removeDraft(record.id);
    this.log('info', `saved ${path.basename(file)}`);
  }

  private draftFile(id: string): string {
    return path.join(this.dir, 'drafts', `${id}.ael`);
  }

  private readDraft(id: string): string | null {
    try {
      return fs.readFileSync(this.draftFile(id), 'utf8');
    } catch {
      return null;
    }
  }

  private writeDraft(id: string, source: string): void {
    if (source.length > MAX_SOURCE_CHARS) throw new EditorError('too_large', 'The workflow is too large to keep.');
    writePrivate(this.draftFile(id), source);
  }

  private removeDraft(id: string): void {
    fs.rmSync(this.draftFile(id), { force: true });
  }

  private get storeFile(): string {
    return path.join(this.dir, 'documents.json');
  }

  private load(): void {
    let text: string;
    try {
      text = fs.readFileSync(this.storeFile, 'utf8');
    } catch {
      return; // nothing open yet
    }
    try {
      this.records = StoreSchema.parse(JSON.parse(text)).documents;
    } catch {
      // Keep the unreadable list for inspection rather than overwriting it.
      const aside = `${this.storeFile}.unreadable`;
      fs.renameSync(this.storeFile, aside);
      this.log('warn', `the editor's document list was unreadable; moved it to ${path.basename(aside)}`);
    }
  }

  private persist(): void {
    writePrivate(this.storeFile, `${JSON.stringify({ version: 1, documents: this.records }, null, 2)}\n`);
  }
}

function newId(): string {
  return `d${crypto.randomBytes(6).toString('hex')}`;
}

/** Text with \n line endings and no byte-order mark. */
function normalize(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function readSource(file: string): string {
  let bytes: Buffer;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new EditorError('io_error', `${path.basename(file)} is not a file.`);
    if (stat.size > MAX_FILE_BYTES) {
      throw new EditorError('too_large', `${path.basename(file)} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
    }
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error instanceof EditorError) throw error;
    throw new EditorError('io_error', `Could not read ${path.basename(file)}: ${reason(error)}.`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new EditorError('not_text', `${path.basename(file)} is not UTF-8 text.`);
  }
}

/** Owner-only, written to a temporary file and renamed, so a crash leaves the old or the new. */
function writePrivate(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, data, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw new EditorError('io_error', `Could not write the editor's files: ${reason(error)}.`);
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function samePath(a: string, b: string): boolean {
  // Windows and (by default) macOS file systems ignore case.
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  return fold ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The first workflow's name, to suggest a file name. */
export function workflowName(source: string): string | null {
  return /^\s*workflow\s+([A-Za-z_][A-Za-z0-9_]*)/m.exec(source)?.[1] ?? null;
}

function reason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
  if (code === 'ENOENT') return 'it does not exist';
  if (code === 'ENOSPC') return 'the disk is full';
  return code ?? (error instanceof Error ? error.message : String(error));
}
