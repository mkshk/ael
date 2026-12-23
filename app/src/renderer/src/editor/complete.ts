// Completions: tool names after `use` (the engine's capabilities, saved tools and the agents
// declared in the document), and AEL's keywords elsewhere. Nothing is offered inside strings
// or comments.
import type { Completion, CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { BLOCKS, KEYWORDS } from './ael-language';

export interface ToolChoice {
  name: string;
  detail?: string;
  info?: string;
}

const WORDS: Completion[] = [
  ...KEYWORDS.map((label) => ({ label, type: 'keyword' })),
  ...BLOCKS.map((label) => ({ label, type: 'keyword' })),
  ...['description', 'timeout', 'on_failure'].map((label) => ({ label, type: 'property' })),
];

/** `agent.<name>` for each agent the source declares. */
export function declaredAgents(source: string): string[] {
  return [...source.matchAll(/^\s*agent\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm)].map((m) => `agent.${m[1]}`);
}

export function aelCompletions(tools: () => readonly ToolChoice[]): CompletionSource {
  return (context: CompletionContext): CompletionResult | null => {
    const node = syntaxTree(context.state).resolveInner(context.pos, -1);
    if (/string|comment/.test(node.name)) return null;
    const word = context.matchBefore(/[A-Za-z_][\w.]*$/);
    const line = context.state.doc.lineAt(context.pos);
    const before = line.text.slice(0, (word?.from ?? context.pos) - line.from);
    if (/(^|[\s{;])use\s+$/.test(before)) {
      const agents = declaredAgents(context.state.doc.toString()).map((label) => ({ label, type: 'class', detail: 'agent' }));
      const options: Completion[] = [
        ...tools().map((tool) => {
          const option: Completion = { label: tool.name, type: 'function' };
          if (tool.detail) option.detail = tool.detail;
          if (tool.info) option.info = tool.info;
          return option;
        }),
        ...agents,
      ];
      return { from: word?.from ?? context.pos, options, validFor: /^[\w.]*$/ };
    }
    if (!word || (word.from === word.to && !context.explicit) || word.text.includes('.')) return null;
    return { from: word.from, options: WORDS, validFor: /^\w*$/ };
  };
}
