"""Which language a source file is in, and its tree-sitter parser and tags query.

The grammars are Python wheels (the `code` extra, all MIT): nothing is fetched at run time. A grammar's own
`queries/tags.scm` names what a file defines (`@definition.function`, `@definition.class`, ...) and what it uses
(`@reference.call`, ...), the convention GitHub's code navigation and aider's repo map use. TypeScript takes
JavaScript's query with its own on top, as its grammar extends JavaScript's; Bash has none, so it gets the small
one below. Without the extra, `available()` is False and the index keeps files and hashes only.
"""
from __future__ import annotations

import importlib
import os
import threading
from dataclasses import dataclass
from typing import Any

# extension -> language
EXTENSIONS = {
    ".py": "python", ".pyi": "python",
    ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
    ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx",
    ".go": "go", ".rs": "rust", ".java": "java",
    ".c": "c", ".h": "c", ".cc": "cpp", ".cpp": "cpp", ".cxx": "cpp", ".hpp": "cpp", ".hh": "cpp", ".hxx": "cpp",
    ".cs": "c_sharp", ".rb": "ruby", ".php": "php", ".sh": "bash", ".bash": "bash",
}
# language -> (module, function giving the language, modules whose tags.scm make its query)
GRAMMARS = {
    "python": ("tree_sitter_python", "language", ("tree_sitter_python",)),
    "javascript": ("tree_sitter_javascript", "language", ("tree_sitter_javascript",)),
    "typescript": ("tree_sitter_typescript", "language_typescript", ("tree_sitter_javascript", "tree_sitter_typescript")),
    "tsx": ("tree_sitter_typescript", "language_tsx", ("tree_sitter_javascript", "tree_sitter_typescript")),
    "go": ("tree_sitter_go", "language", ("tree_sitter_go",)),
    "rust": ("tree_sitter_rust", "language", ("tree_sitter_rust",)),
    "java": ("tree_sitter_java", "language", ("tree_sitter_java",)),
    "c": ("tree_sitter_c", "language", ("tree_sitter_c",)),
    "cpp": ("tree_sitter_cpp", "language", ("tree_sitter_cpp",)),
    "c_sharp": ("tree_sitter_c_sharp", "language", ("tree_sitter_c_sharp",)),
    "ruby": ("tree_sitter_ruby", "language", ("tree_sitter_ruby",)),
    "php": ("tree_sitter_php", "language_php", ("tree_sitter_php",)),
    "bash": ("tree_sitter_bash", "language", ()),
}
# Patterns AEL adds to a grammar's own query.
EXTRA = {
    "typescript": """
(type_alias_declaration name: (type_identifier) @name) @definition.type
(enum_declaration name: (identifier) @name) @definition.enum
""",
    "bash": """
(function_definition name: (word) @name) @definition.function
(command name: (command_name (word) @name)) @reference.call
""",
}
EXTRA["tsx"] = EXTRA["typescript"]
# Names of other languages, for files the index keeps without symbols.
TEXT = {
    ".json": "json", ".md": "markdown", ".mdx": "markdown", ".html": "html", ".htm": "html", ".css": "css",
    ".scss": "scss", ".yaml": "yaml", ".yml": "yaml", ".toml": "toml", ".txt": "text", ".svg": "svg",
    ".vue": "vue", ".svelte": "svelte", ".astro": "astro", ".sql": "sql", ".kt": "kotlin", ".swift": "swift",
}


@dataclass
class Grammar:
    name: str
    language: Any  # tree_sitter.Language
    query: Any  # tree_sitter.Query


_lock = threading.Lock()
_loaded: dict[str, Grammar | None] = {}


def available() -> bool:
    try:
        importlib.import_module("tree_sitter")
    except ImportError:
        return False
    return True


def language_of(path: str) -> str | None:
    """The language of a file by its extension: one with a grammar, or another the index names."""
    ext = os.path.splitext(path)[1].lower()
    return EXTENSIONS.get(ext) or TEXT.get(ext)


def grammar(name: str) -> Grammar | None:
    """The parser and tags query of a language, loaded once; None without the grammar."""
    if name not in GRAMMARS:
        return None
    with _lock:
        if name in _loaded:
            return _loaded[name]
        try:
            import tree_sitter as ts
            module, fn, queries = GRAMMARS[name]
            language = ts.Language(getattr(importlib.import_module(module), fn)())
            source = "\n".join(_tags(importlib.import_module(m)) for m in queries) + EXTRA.get(name, "")
            loaded: Grammar | None = Grammar(name, language, ts.Query(language, source))
        except Exception:  # noqa: BLE001 (a missing or broken grammar: files of that language get no symbols)
            loaded = None
        _loaded[name] = loaded
        return loaded


def _tags(module) -> str:
    path = os.path.join(os.path.dirname(module.__file__), "queries", "tags.scm")
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def versions() -> dict[str, str]:
    """The installed grammar packages and their versions, for `code.index_status`."""
    from importlib.metadata import PackageNotFoundError, version
    out = {}
    for package in ["tree-sitter"] + sorted({m.replace("_", "-") for m, _, _ in GRAMMARS.values()}):
        try:
            out[package] = version(package)
        except PackageNotFoundError:
            pass
    return out
