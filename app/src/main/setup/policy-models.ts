// The [models] section setup proposes for the profile's policy (engine/src/ael/models/config.py).
//
// The policy is the person's: the app changes it only through PUT /v1/policy with the presence
// token, after the person reads the change and clicks Apply (docs/decisions/0004). This module
// builds the section and swaps it into the policy text; everything else in the file stays as
// the person wrote it.
import type { Role } from '../../shared/setup';

export interface ModelsSectionOptions {
  url: string;
  roles: Partial<Record<Role, string>>;
  chatOptions: Record<string, unknown>;
  tier: string;
  catalogVersion: string;
}

const ROLE_ORDER: Role[] = ['default', 'vision', 'coder', 'embed', 'computer'];

/** A TOML basic string. JSON's escapes are valid TOML for the characters model names use. */
function str(value: string): string {
  return JSON.stringify(value);
}

function inlineTable(values: Record<string, unknown>): string {
  const parts = Object.entries(values).map(([key, value]) => {
    if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error(`option name ${key} cannot be written`);
    if (typeof value === 'number' && Number.isFinite(value)) return `${key} = ${value}`;
    if (typeof value === 'boolean') return `${key} = ${value}`;
    if (typeof value === 'string') return `${key} = ${str(value)}`;
    throw new Error(`option ${key} cannot be written`);
  });
  return parts.length ? `{ ${parts.join(', ')} }` : '{}';
}

export function modelsSection(options: ModelsSectionOptions): string {
  const lines = [
    `# Model roles, written by AEL setup for tier ${options.tier} (catalog ${options.catalogVersion}).`,
    '# Workflows name roles, never models. Change them here, or run setup again.',
    '[models]',
    'provider = "ollama"',
    `url = ${str(options.url)}`,
    `options = ${inlineTable(options.chatOptions)}`,
    '',
    '[models.roles]',
  ];
  for (const role of ROLE_ORDER) {
    const model = options.roles[role];
    if (!model) continue;
    // Embedding models take no context size: their own (empty) options replace the shared ones.
    lines.push(role === 'embed' ? `embed = { model = ${str(model)}, options = {} }` : `${role} = ${str(model)}`);
  }
  return lines.join('\n') + '\n';
}

export const HEADER = /^\s*\[\[?\s*([A-Za-z0-9_."'-]+?)\s*\]\]?\s*(#.*)?$/;

/** A test for the headers of one table and its sub-tables: `[name]`, `[name.x]`, `[[name.x]]`. */
export function tableNamed(table: string): (header: string) => boolean {
  return (name) => {
    const bare = name.replace(/["']/g, '');
    return bare === table || bare.startsWith(`${table}.`);
  };
}

const isModelsHeader = tableNamed('models');

/**
 * The policy's current [models] tables (with the comment lines just above them), and the
 * policy without them. Multi-line strings are skipped, so a `[` inside one is not a header.
 */
export function splitModels(policy: string): { section: string | null; rest: string[]; at: number } {
  return splitTables(policy, isModelsHeader);
}

/** The policy's tables whose headers `isTable` accepts (see splitModels), and the policy without them. */
export function splitTables(policy: string, isTable: (header: string) => boolean): { section: string | null; rest: string[]; at: number } {
  const lines = policy.split(/\r?\n/);
  const rest: string[] = [];
  const section: string[] = [];
  let inModels = false;
  let at = -1;
  let fence: string | null = null;
  for (const line of lines) {
    if (fence) {
      (inModels ? section : rest).push(line);
      if (line.includes(fence)) fence = null;
      continue;
    }
    const header = HEADER.exec(line);
    if (header) {
      const models = isTable(header[1] ?? '');
      if (models && !inModels) {
        // Comment lines directly above the header belong to it.
        const comments: string[] = [];
        while (rest.length && /^\s*#/.test(rest[rest.length - 1] ?? '')) comments.unshift(rest.pop() as string);
        if (at < 0) at = rest.length;
        section.push(...comments);
      }
      inModels = models;
    }
    (inModels ? section : rest).push(line);
    const quotes = (line.match(/"""|'''/g) ?? []).length;
    if (quotes % 2 === 1) fence = line.includes('"""') ? '"""' : "'''";
  }
  const text = section.join('\n').trim();
  return { section: text ? text + '\n' : null, rest, at };
}

/** The policy with its [models] tables replaced by `section` (or appended if it had none). */
export function withModels(policy: string, section: string): { text: string; before: string | null } {
  return withTables(policy, isModelsHeader, section);
}

/** The policy with the tables `isTable` accepts replaced by `section` (or appended if it had none). */
export function withTables(policy: string, isTable: (header: string) => boolean, section: string): { text: string; before: string | null } {
  const { section: before, rest, at } = splitTables(policy, isTable);
  const out = [...rest];
  while (out.length && out[out.length - 1] === '') out.pop();
  const block = section.trimEnd().split('\n');
  if (at >= 0) {
    const head = out.slice(0, at);
    const tail = out.slice(at);
    while (head.length && head[head.length - 1] === '') head.pop();
    const joined = [...head, ...(head.length ? [''] : []), ...block, ...(tail.length ? ['', ...tail] : [])];
    return { text: joined.join('\n') + '\n', before };
  }
  return { text: [...out, ...(out.length ? [''] : []), ...block].join('\n') + '\n', before };
}

/** True when the policy's [models] tables say exactly what `section` says (comments aside). */
export function sameModels(policy: string, section: string): boolean {
  const strip = (text: string | null): string =>
    (text ?? '')
      .split('\n')
      .map((l) => l.replace(/#.*$/, '').trim())
      .filter(Boolean)
      .join('\n');
  return strip(splitModels(policy).section) === strip(section);
}

/** A grant written over several lines: Settings leaves it to the policy file. */
export class MultiLineGrant extends Error {
  constructor(readonly scope: string) {
    super(`The policy writes the ${scope} grant over several lines: change it in the policy file.`);
  }
}

/**
 * The policy with the `scope` line of [permissions] replaced by `line` (removed when null; added at
 * the end of the table, or in a new [permissions] table, when there is none). Throws MultiLineGrant
 * when the policy writes that grant over several lines.
 */
export function withScopeLine(policy: string, scope: string, line: string | null): string {
  const lines = policy.split(/\r?\n/);
  let start = -1;
  let end = lines.length;
  let firstHeader = -1;
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const current = lines[i] ?? '';
    if (fence) {
      if (current.includes(fence)) fence = null;
      continue;
    }
    const header = HEADER.exec(current);
    if (header) {
      if (firstHeader < 0) firstHeader = i;
      if (start >= 0 && end === lines.length) end = i;
      if ((header[1] ?? '').replace(/["']/g, '') === 'permissions' && start < 0) start = i;
    }
    const quotes = (current.match(/"""|'''/g) ?? []).length;
    if (quotes % 2 === 1) fence = current.includes('"""') ? '"""' : "'''";
  }
  const out = [...lines];
  if (start < 0) {
    if (line === null) return policy;
    const block = ['[permissions]', line, ''];
    if (firstHeader < 0) {
      while (out.length && out[out.length - 1] === '') out.pop();
      return [...out, ...(out.length ? [''] : []), ...block].join('\n');
    }
    out.splice(firstHeader, 0, ...block);
    return out.join('\n');
  }
  const escaped = scope.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const key = new RegExp(`^\\s*(?:"${escaped}"|'${escaped}'${/^[A-Za-z0-9_-]+$/.test(scope) ? `|${escaped}` : ''})\\s*=`);
  const at = out.findIndex((l, i) => i > start && i < end && key.test(l));
  if (at >= 0) {
    const value = (out[at] ?? '').replace(/#.*$/, '');
    if ((value.match(/\[/g) ?? []).length !== (value.match(/\]/g) ?? []).length) {
      throw new MultiLineGrant(scope);
    }
    if (line === null) out.splice(at, 1);
    else out[at] = line;
    return out.join('\n');
  }
  if (line === null) return policy;
  let last = start;
  for (let i = start + 1; i < end; i += 1) if (/^\s*[^\s#]/.test(lines[i] ?? '')) last = i;
  out.splice(last + 1, 0, line);
  return out.join('\n');
}
