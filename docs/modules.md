# Modules

Modules are optional add-ons that the desktop app installs only when the person asks. Each runs on this
computer, in its own process, with its own Python environment. They provide speech to text, text to speech,
images, video, and OCR on Linux. This page covers what ships, how a module is described, installed and run,
and how to add one. The choices behind it are in
[decision 0016](decisions/0016-modules.md). Its plan milestone is M8 in
[DESKTOP_PLAN.md](plan/DESKTOP_PLAN.md).

## What ships

The catalogue is the repository's [`modules/`](../modules) folder. The app packages it under
`resources/modules`.

| Module | Capabilities | Runs as | Models | Fits |
|---|---|---|---|---|
| **Images and video** (`comfyui`) | `image.generate`, `video.from_image`, `video.from_text` | a ComfyUI v0.50.0 server, started on demand | Z-Image-Turbo (image, default, 10.0 GB); Wan 2.2 TI2V 5B (video, default, 18.1 GB); Wan 2.2 I2V 14B as 4-bit GGUF (28.7 GB, **not verified**); LTX-2.3 22B fp8 (39.0 GB, **not verified**, licence to accept) | Runs well on Linux and Windows with an NVIDIA GPU that has 6 GB or more and a driver for CUDA 13. Runs slowly on the CPU, on AMD GPUs (which run on the CPU for now) and on Apple Silicon with 16 GB and macOS 14. Does not run on Intel Macs. |
| **Speech to text** (`speech`) | `media.transcribe` | a job (faster-whisper 1.2.1) | Whisper large-v3-turbo (default, 1.6 GB), Whisper small (0.5 GB) | Linux and Windows, on an NVIDIA GPU (4 GB, CUDA 12 driver) or the CPU; Apple Silicon on macOS 14+; Intel Macs slowly. |
| **Voice** (`voice`) | `media.speak` | a job (kokoro-onnx 0.6.1) | Kokoro-82M v1.0 (0.35 GB) | Every target, on the CPU (macOS 14+). |
| **Text in images** (`ocr`) | the engine's OCR (`AEL_OCR=module`), and computer use's targets found by their text (version 1.1.0 adds the `boxes` op: lines with their boxes) | a job (RapidOCR) | none (the models come in the package) | Linux only; macOS and Windows use their own OCR. An installed 1.0.0 shows an update, which downloads the module again (about 145 MB); until then computer use's text targets go to the vision model. |
| **TypeScript language server** (`typescript-lsp`) | `code.definition`, `code.references`, `code.rename_symbol`, `code.diagnostics` for TypeScript, TSX and JavaScript | a language server (TypeScript 7.1.2's native `tsc --lsp --stdio`, Apache-2.0) | none | Linux x64, Windows x64, Intel and Apple Silicon Macs. 10.7–11.6 MB to download. |
| **Python language server** (`python-lsp`) | the same four, for Python | a language server (pyright 1.1.414, MIT) on Node.js 24.24.0 for modules | none | Every target. 4.2 MB, plus Node.js for modules once (about 38–58 MB). |

Download sizes depend on the computer. On Linux with NVIDIA, the ComfyUI packages are 3.4 GB (PyTorch with
CUDA). On Linux or Windows without NVIDIA they are 0.4–0.5 GB, and on Apple Silicon 0.3 GB. The models come on
top. `ael modules` shows the fit and sizes for this computer.

The two unverified video models are listed for people with the hardware. AEL checks only that their graphs
are valid ComfyUI graphs and that the manifest's parameters exist in them. They have never been run, and the
Modules screen marks them "Not verified". The 14B GGUF model needs the ComfyUI-GGUF custom node (Apache-2.0),
which the app installs with that model only.

## The Modules screen

Modules is a rail item (`#/modules`). The screen shows this computer at the top (OS, accelerator, GPU and its
memory, RAM), then one card per module. Each card shows:

- how well the module runs here: **Runs well**, **Runs slowly** or **Does not run here**, with the reasons
  in sentences;
- the capabilities it provides, and the licences of its parts (each opens its project page in the browser);
- its models, each with a checkbox, its size, its licence and how well it runs here. A model whose licence
  must be accepted (LTX-2.3) has an "I accept" box;
- **Install**, **Update** (a newer version ships with the app) or **Apply changes** (models added or
  removed), with the download size;
- while it works: the step, a progress bar, bytes done and **Cancel**;
- **Remove**, which asks first;
- **Stop**, while the ComfyUI server runs, which frees the GPU at once.

Installing, changing models, removing and opening a licence each need a click or key press just before (the
user-presence gate). Only one install or removal runs at a time.

## The manifest

`modules/<id>/module.json`, schema `ael-module/1`. The engine reads and checks it
(`engine/src/ael/modules/manifest.py`). A manifest that fails the check is reported on the Modules screen and
by `ael modules`, and is never installed.

| Key | What it holds |
|---|---|
| `schema`, `id`, `version`, `name`, `summary`, `description` | `id` is lower-case letters, digits and dashes; `version` is `MAJOR.MINOR.PATCH`. |
| `capabilities` | The capability names it provides, such as `media.speak`. Each must be provided by at least one model, if the module has models. |
| `components` | `{name, version?, licence, url}` for each part, shown on the card. |
| `runtime` | `{"kind": "job", "entry": "runner.py"}`, `{"kind": "server", "entry", "args", "health", "ready_timeout_s", "idle_stop_s"}`, or `{"kind": "lsp", "languages", "command"}` for a language server ([engine/docs/CODE.md](../engine/docs/CODE.md)). An `lsp` command starts with `{node}` (Node.js for modules) or `{files}/<path>` (the unpacked package), and its other parts are plain words or `{files}/<path>`. |
| `files` | The module's own files copied from the catalogue (`runner.py`, `extra_model_paths.yaml`). |
| `archives` | Source archives unpacked into the version folder: `{url, sha256, size, dest, format: "tar.gz", strip}`. |
| `variants` | One per computer kind: `{lock, index, extra_index, accelerator, download_bytes}`. `lock` is `locks/<variant>.txt`; the indexes may be PyPI or download.pytorch.org only. An `lsp` module's variants have no lock or index; they may have their own `archives` and `command` (Windows' `tsc.exe`). |
| `fit` | Rules, tried in order (below). |
| `models` | `{id, name, summary, capabilities, default, verified, licence: {name, url, also?}, accept_licence, fit, files, custom_nodes, workflows, options}`. |

Every downloaded file is pinned by URL, SHA-256 and size. URLs may be on `https://huggingface.co/`,
`https://github.com/` or, for npm package tarballs only, `https://registry.npmjs.org/`. A `dest` is a relative path with no `..`, no backslash and no drive letter.

### Fit rules

A rule is `{when, state, variant?, reason?}`. `when` may test:

- `target`: a list of `linux-x64`, `win-x64`, `mac-x64` and `mac-arm64`;
- `accelerator`: `nvidia`, `amd`, `apple` or `cpu`;
- `min_vram_gb`, `min_memory_gb` (Apple Silicon's unified memory), `min_ram_gb`;
- `min_cuda`: the newest CUDA the NVIDIA driver supports, from `nvidia-smi`;
- `min_macos`.

The machine profile comes from `ael doctor` (cached for ten minutes; **Check this computer again** probes
again). Memory tests allow half a GiB of slack, because cards report a little less than their marketing size.

The first rule that matches decides:

- the state: `compatible`, `slow` or `unsupported`;
- for the module's own rules, the variant to install. `{target}` in a variant name is replaced with the
  target.

`slow` and `unsupported` rules must say why. Each model's rules are then tried against the chosen variant's
accelerator, and the worse of the two states wins. Without a matching rule, the module or model does not run
here.

### ComfyUI graphs

A model's `workflows` map each capability to a graph in ComfyUI's API format, kept in
`modules/comfyui/workflows/`:

- `params` maps each parameter to the node inputs it sets: `[[node id, input name], ...]`.
- `defaults` and `limits` give each parameter's default and `[min, max]`.

Each capability needs certain parameters:

- `image.generate`: `prompt`, `width`, `height`, `seed`, `prefix`;
- video: those, plus `length` and `fps`;
- `video.from_image`: also `image`.

The check fails when a graph lacks a node input that the map names. A model's `options` hold settings that
its runner reads: `size_multiple`, `fps` and `frame_multiple`.

## Installing

The engine decides and the app carries it out:

1. `GET /v1/modules` gives the view: fit, variants, sizes, licences, and what is installed and running.
2. `POST /v1/modules/<id>/plan` with the chosen models (and the accepted licences) gives exactly what to
   download and copy. The plan is refused when the module or a model does not run here (409), when a licence
   was not accepted (409), or for an unknown model (400).
3. The app (`app/src/main/modules/manager.ts`) checks the plan again:
   - the module's files must come from the app's own catalogue folder;
   - every path must stay inside its folder;
   - every file must carry a SHA-256;
   - the disk must have room, plus 1 GiB to spare.
4. It asks the engine to release the module (`POST /v1/modules/<id>/release`). That stops its server, and is
   refused while a run is using the module.
5. It installs Python 3.12 and uv for modules if they are missing. These are the app's pinned ones from
   `catalog/runtimes.json`, kept in `<data>/modules/.runtime/` apart from the Workspace's.
   A language server needs no Python: it skips this step and the next. When its plan says
   `runtimes: ["node"]`, the app installs Node.js for modules (24.24.0, from `catalog/runtimes.json`) there too.
6. It creates `venv/` and installs the lock with uv:
   - `--require-hashes --no-deps --only-binary :all:`, from the indexes the variant names;
   - uv's cache is in `<data>/modules/.cache/uv`;
   - nothing resolves dependencies at install time.
7. It unpacks the archives (ComfyUI's source) and downloads the models' files through setup's downloader:
   resumable, SHA-256-checked, allowlisted hosts only. A file already there is hashed rather than downloaded
   again. Verified files are recorded in `models/.verified.json`, so a second install neither hashes nor
   downloads them.
8. It deletes the files of models that were left out, unless a kept model shares them.
9. Last, it writes `installed.json`. Until then the engine does not see the module.
10. It deletes older versions, the downloaded archives and uv's cache.

An update builds the new version beside the old one, and the old one keeps working until the switch. Adding a
model to an installed module of the same version and variant installs no packages. The module's own small
files are copied at every install, so an app update that changes a runner reaches an installed copy.

Cancelling stops the download or uv at once. The partial files stay for the next attempt. `installed.json` is
not written, so a half-done install never counts.

## Folders

```
<data>/modules/
  .runtime/python-<version>/  .runtime/uv-<version>/   Python and uv for modules (marker .ael-runtime.json)
  .runtime/node-<version>/                              Node.js for modules, for the Python language server
  .downloads/  .cache/uv/                               during an install only
  <id>/
    installed.json        {schema: "ael-module-install/1", id, version, variant, models, installed_at}
    <version>/            module.json, the module's files, workflows, locks/<variant>.txt, venv/, app/ComfyUI/,
                          custom_nodes/ (ComfyUI-GGUF, with the 14B model only)
    models/               model files, kept across versions; .verified.json
    work/                 ComfyUI's input, output and database
    logs/server.log       a server module's output, overwritten at each start
```

`<data>` is the data root: the app's data folder, or `ael serve --data-dir` / `AEL_DATA_DIR`. Reset in Setup
removes it along with everything else.

## Running

### Jobs

A `job` module runs as one process per call: `<venv python> <version>/<entry>`. The request goes in as one
JSON object on stdin, which is then closed. The process answers with JSON lines on stdout:

```
{"event": "progress", "fraction": 0.4, "message": "Transcribing"}
{"event": "log", "message": "..."}
{"event": "result", "value": {...}}
{"event": "error", "type": "ModuleFailed", "message": "..."}
```

Every request carries:

- `models_dir`;
- `model`, with its id and options;
- `device`, the variant's accelerator.

Other lines on stdout are ignored. The last 4 KB of stderr go into the error when the process fails without
saying why.

### Servers

A `server` module (ComfyUI) starts when a call needs it:

- it listens on `127.0.0.1` on a port picked at start (`{port}`, `{work}`, `{models}` and `{home}` in `args`
  are filled in);
- the engine waits for `health` to answer 200, for at most `ready_timeout_s`;
- it stops `idle_stop_s` (600 s) after the last call, when the engine exits, on **Stop**, or on release.

ComfyUI runs with:

- `--offline`;
- `--disable-all-custom-nodes --whitelist-custom-nodes ComfyUI-GGUF`;
- `--preview-method none`;
- its own base, models and custom-nodes folders.

A call copies the input image into ComfyUI's input folder, fills the graph, and queues it with
`POST /api/prompt`. It follows the websocket for progress, then reads `/api/history/<id>` for the files.
Cancelling interrupts ComfyUI and removes the job from its queue.

ComfyUI has no token or password option. Decision 0016 explains why a server open to other programs on this
computer is accepted while it runs.

### The environment

A module's environment is a short allowlist of the engine's own (PATH, HOME, temp, locale, and a few
OS-specific variables). No API keys, tokens or other secrets reach it. It also sets `HF_HUB_OFFLINE=1`,
`TRANSFORMERS_OFFLINE=1`, `HF_HUB_DISABLE_TELEMETRY=1` and `DO_NOT_TRACK=1`. The runners
download nothing, since every model file is installed by the app. Cancelling a run or a timeout ends the
process and its children.

### One model at a time on the GPU

On a GPU variant (NVIDIA or Apple), a media job holds the GPU alone (`engine/src/ael/modules/gpu.py`):

- it waits until no other media job and no model call is running in this engine;
- it asks the local Ollama servers in the policy to unload every model (`keep_alive: 0`), loopback addresses
  only;
- model calls that start meanwhile wait for it to finish.

Before a model call starts, an idle ComfyUI that still holds a model is asked to free its memory
(`POST /api/free`). CPU variants (Voice, OCR, Speech on the CPU) do not take the GPU.

## Capabilities

The contracts are in `engine/src/ael/capabilities/manifests/media.json`
([CAPABILITIES.md](../engine/docs/CAPABILITIES.md), "Media").

- Each needs the module that provides it: `requirements.modules` names the capability.
- Readiness says `needs_setup` ("install Images and video (Z-Image-Turbo) in Modules") until the module is installed, or
  `unsupported` with the reason when no module that provides it fits this computer.
- Long calls report `capability_progress` events, at most two a second, with `fraction` (0–1 or null) and
  `message`. The run page shows them as a progress bar under the running step.

## Command line

```
ael modules                          what fits this computer, and what is installed
ael modules list --json
ael modules plan comfyui --model z-image-turbo --model wan22-5b
ael modules plan comfyui --model ltx-23 --accept ltx-23 --json
```

`--data-dir` and `--catalog` point at other folders. `plan` prints what an install would download and exits
with 1 when it is refused. The CLI installs nothing; only the app does.

## Pinning

`scripts/modules/pin_modules.py` writes each variant's lock with `uv pip compile`:

- for that OS and CPU, wheels only, with every hash, Python 3.12;
- macOS 14 wheels for macOS;
- with `--exclude-newer` at a fixed time, so a re-run gives the same locks.

It also fills in `download_bytes` from the indexes' metadata. For file pins it takes the SHA-256 that Hugging
Face records for large files. It hashes small files and GitHub archives itself.

```
python scripts/modules/pin_modules.py
python scripts/modules/pin_modules.py --check --skip-files
python scripts/modules/pin_modules.py --only voice
```

CI runs `--check --skip-files` on Linux. To take newer packages, move `EXCLUDE_NEWER` forward, run the
script, and commit what changes.

## Privacy

Installing downloads only what the plan pins, and only from:

- Hugging Face at a pinned commit (`huggingface.co/<owner>/<repo>/resolve/<40 hex>/...`, then its `*.hf.co`
  CDN, or for a small file the same commit under `huggingface.co/api/resolve-cache/models/`);
- GitHub source archives (`codeload.github.com`);
- PyPI and download.pytorch.org, through uv.

Running a module sends nothing anywhere. Inputs, outputs and models stay in the data folder and in the paths
the workflow names. Licence links open in the person's browser.

## Tests

- Engine: `engine/tests/test_modules.py` and `test_modules_serve.py` cover:
  - the shipped manifests and their fits on sample computers;
  - the manifest checks and plans;
  - jobs against a fake runner (`fake_module_runner.py`) and ComfyUI against a fake server (`fake_comfy.py`);
  - the GPU arbiter, the capabilities, and `ael modules`.
- App:
  - `app/tests/unit/modules.test.ts`: the installer against a fake engine and a fake uv;
  - `download.test.ts` and `archive.test.ts`: the allowlist and the tar options;
  - `events.test.ts`: progress events;
  - `app/tests/e2e/modules.spec.ts`: the screen.
- Real installs: `app/tests/integration/modules.test.ts`. It installs each module with the app's installer
  against a real `ael serve`, runs an AEL workflow with it, installs again (nothing may download twice), and
  removes it.

  ```
  cd app
  AEL_MODULES_TEST=1 AEL_MODULES=voice,speech AEL_SPEECH_MODEL=whisper-small pnpm exec vitest run -c vitest.integration.config.mts tests/integration/modules.test.ts
  ```

  CI's `modules` job runs it for Voice and Speech on Linux, Windows and Intel macOS, and for OCR on Linux.
  `AEL_MODULES=comfyui` makes a picture and a two-second clip from it. It needs an NVIDIA GPU and about
  32 GB of downloads, and has run on the dev box's RTX 3070 Laptop (8 GB).

## Adding a module

1. Make `modules/<id>/` with `module.json`, `requirements.in` (and `requirements-<accelerator>.in` if
   packages differ by accelerator), and the runner. A job runner reads one JSON request on stdin and speaks
   the JSON lines above. It must download nothing.
2. Run `pin_modules.py --only <id>` to write the locks, sizes and checksums.
3. Add the capability contracts to a manifest under `engine/src/ael/capabilities/manifests/`, with
   `requirements.modules` naming them, and an implementation that calls `ael.modules.provider` and
   `run_job` (`impl/media.py` shows how).
4. Add its fits to `test_modules.py`, and run the real install test for it.
5. `app/scripts/check-package.mjs` checks that the packaged app ships the same files.
