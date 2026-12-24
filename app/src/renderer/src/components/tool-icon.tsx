// Capability icons. The engine names a lucide icon in each contract's `ui.icon`; only the
// names in this map are drawn (an explicit list keeps the bundle small and lets no contract
// pull in arbitrary code). Others get a generic icon.
import {
  AppWindow,
  Binary,
  Braces,
  Copy,
  Database,
  File,
  FileDiff,
  FilePen,
  FileQuestion,
  FileText,
  FolderSearch,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  Globe,
  Hash,
  Info,
  ListOrdered,
  Puzzle,
  Scissors,
  Search,
  Sparkles,
  SquareTerminal,
  Table,
  Tags,
  Terminal,
  Trash2,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '../lib/cn';

const ICONS: Record<string, LucideIcon> = {
  'app-window': AppWindow,
  binary: Binary,
  braces: Braces,
  copy: Copy,
  database: Database,
  file: File,
  'file-diff': FileDiff,
  'file-pen': FilePen,
  'file-question': FileQuestion,
  'file-text': FileText,
  'folder-search': FolderSearch,
  'folder-tree': FolderTree,
  'git-branch': GitBranch,
  'git-commit-horizontal': GitCommitHorizontal,
  globe: Globe,
  hash: Hash,
  info: Info,
  'list-ordered': ListOrdered,
  scissors: Scissors,
  search: Search,
  sparkles: Sparkles,
  'square-terminal': SquareTerminal,
  table: Table,
  tags: Tags,
  terminal: Terminal,
  'trash-2': Trash2,
  workflow: Workflow,
};

export function ToolIcon({ name, className }: { name?: string | undefined; className?: string }): React.JSX.Element {
  const Icon = (name && ICONS[name]) || Puzzle;
  return <Icon aria-hidden="true" className={cn('size-4', className)} />;
}
