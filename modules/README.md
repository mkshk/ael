# AEL modules

Optional add-ons the desktop app installs on request: speech to text, text to speech, images and video,
OCR on Linux, and language servers for TypeScript and Python (the code tools). Each folder holds one module:

- `module.json`: the manifest (schema `ael-module/1`, described in [docs/modules.md](../docs/modules.md));
- `requirements.in`: the Python packages it needs, and `locks/<variant>.txt`: the same, resolved and
  hash-locked for each kind of computer by `scripts/modules/pin_modules.py`;
- the module's own scripts (`runner.py`) and, for ComfyUI, its graphs (`workflows/`).

Nothing here is installed by default. The app downloads a module only when the person asks for it, into
its data folder, and checks every file against the SHA-256 pinned here.

To change a module, edit its `module.json` or `requirements*.in`, then pin it again from the repository root
with the dev environment sourced:

```
python scripts/modules/pin_modules.py --only voice
python scripts/modules/pin_modules.py --check --skip-files
```

The locks take packages published before `EXCLUDE_NEWER` in the script, so they come out the same each time.
CI runs the check. Git checks these files out byte for byte as committed on every OS (`-text` in
`.gitattributes`), because the package check compares the packaged copy with them.
