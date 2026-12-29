"""AEL's documents (decision 0025): a store in the profile, Yjs documents the person and tasks edit live.

- `model`: Plate's nodes, Markdown with block ids, export blocks (standard library only);
- `ydoc`: the Yjs layout the app's editor binds to (pycrdt);
- `store`: `Documents`, the SQLite store and the loaded documents;
- `edit`: block edits by id, as the document tools make them.

`ydoc`, `store` and `edit` need pycrdt (the engine's `documents` extra); `model` does not.
"""
