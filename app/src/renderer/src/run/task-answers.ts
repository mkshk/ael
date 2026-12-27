// A human.form question's fields and the answer the engine checks (engine docs/PERSON.md): pure, so unit tests
// run in Node.

export interface FormField {
  name: string;
  kind: string;
  label: string;
  required: boolean;
  choices: string[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** The fields as the question gives them; malformed ones are left out. */
export function fieldsOf(raw: unknown): FormField[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((f) => {
    if (typeof f !== 'object' || f === null) return [];
    const r = f as Record<string, unknown>;
    if (typeof r.name !== 'string') return [];
    return [{ name: r.name, kind: str(r.kind) || 'text', label: str(r.label) || r.name, required: r.required !== false, choices: strings(r.choices) }];
  });
}

/** The form's values as the engine checks them: numbers as numbers, yes or no as true or false, empty as null. */
export function formAnswer(fields: readonly FormField[], values: Record<string, string>): { answer: Record<string, unknown>; problems: string[] } {
  const answer: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const f of fields) {
    const raw = (values[f.name] ?? '').trim();
    if (!raw) {
      if (f.required) problems.push(f.label);
      answer[f.name] = null;
    } else if (f.kind === 'number') {
      const n = Number(raw);
      if (Number.isFinite(n)) answer[f.name] = n;
      else problems.push(f.label);
    } else if (f.kind === 'yes_no') answer[f.name] = raw === 'yes';
    else answer[f.name] = f.kind === 'long_text' ? (values[f.name] ?? '') : raw;
  }
  return { answer, problems };
}
