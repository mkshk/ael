"""The code index and the coding tools' helpers (M14, docs/decisions/0023-m14-coding-tools.md).

- `langs`: which language a file is in, and its tree-sitter parser and tags query (the `code` extra).
- `index`: the index of one project folder: its files with their hashes in a Merkle tree, the symbols each
  file defines and the names it uses, kept in SQLite next to the policy and brought up to date on each use.
- `repomap`: the files and definitions that matter most, ranked over the graph of which file uses what
  another defines (PageRank, as aider's repo map does), rendered within a character budget.
"""
