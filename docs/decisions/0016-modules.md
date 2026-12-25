# 0016. Modules: speech, voice, images and video, and OCR on Linux (M8)

- Status: items 1–4 were decided by the owner on 2026-12-25:
  - download everything needed to verify the modules on the dev box (about 38 GB);
  - Z-Image-Turbo for images;
  - Kokoro-82M for the voice;
  - list Wan 2.2 14B and LTX-2 as well, marked not verified.

  The agent proposes the other items, from the plan's M8 and the facts below, for the owner to confirm.
  Item 7 is a deviation from the plan's section 5.1. Built in M8 (PR #14).
- Date: 2026-12-25

## Context

The plan's M8 has two parts.

- **M8a, a module system:**
  - a manifest: id, version, licence, requirements, an install recipe with URLs, SHA-256 and a venv lockfile,
    a runtime, capabilities, and how to uninstall;
  - a module manager on the machine profile;
  - progress and cancellation for long jobs;
  - LLMs unloaded before media jobs.

  M6a also left the app's installer for the Linux OCR module to M8.
- **M8b, the first modules:**
  - speech to text: faster-whisper or whisper.cpp;
  - text to speech: Piper or Kokoro;
  - image generation;
  - image-to-video and text-to-video through ComfyUI. ComfyUI is GPL-3.0, runs as a separate process and uses
    torch for CUDA, ROCm, MPS or CPU. The plan names Wan 2.2 TI2V-5B for 8 GB, the Wan 2.2 14B GGUF quants
    and LTX-2 for 16 GB or more.

  Acceptance: on the RTX 3070 8 GB, the module installs and a short clip is generated from an image through an
  AEL workflow; an unsupported profile explains why.

Facts that shaped the design (sources at the end):

- ComfyUI v0.50.0 (2026-12) has no token or password option. On a loopback address it refuses requests whose
  `Origin` does not match `Host`, and cross-site `Sec-Fetch-Site`, which stops ordinary web pages from
  queueing work.
- PyTorch 2.16.0's CUDA builds are for CUDA 13.2, 13.4 and 13.5 (`cu132`, `cu134`, `cu135`). There is
  none for CUDA 12 or 13.0. The oldest, `cu132`, needs an NVIDIA driver for CUDA 13, version 580 or later.
  Its ROCm builds are for Linux only.
- ComfyUI's `requirements.txt` pulls in its workflow templates and embedded docs, about 450 MB. These are
  frontend content that the API never uses, and ComfyUI starts without them.
- CTranslate2 4.9.5, under faster-whisper, is built against CUDA 12 and cuDNN 9. NVIDIA publishes both as pip
  wheels (`nvidia-cublas-cu12`, `nvidia-cudnn-cu12`), so no system CUDA is needed.
- faster-whisper 1.2.1 passes `metadata_errors` to `av.open`. PyAV 19.1.0 removed that argument, so its
  `decode_audio` fails on the current PyAV.
- GNU tar on Linux cannot read zip files. GitHub serves every source archive as both zip and tar.gz.
- LTX-2.5 needs a Hugging Face sign-in, which AEL cannot use. LTX-2.3 (fp8) is not gated.

## Decision

### Decided by the owner

1. **Downloads on the dev box: all of it, about 38 GB.** Every module was installed and run for real on the
   dev box's RTX 3070 Laptop (8 GB): Images and video (ComfyUI packages 3.4 GB, Z-Image-Turbo 10.0 GB,
   Wan 2.2 TI2V 5B 18.1 GB), Speech (large-v3-turbo 1.6 GB plus 1.5 GB of packages with the CUDA 12
   libraries), Voice (0.4 GB) and OCR (0.15 GB). The weights of the two unverified video models (28.7 GB and
   39.0 GB) were not downloaded.
2. **Images: Z-Image-Turbo** (Alibaba Tongyi, Apache-2.0, 6B, 8 steps), in Comfy-Org's repackaging:
   - the int8 diffusion model;
   - the 4-bit Qwen3-4B text encoder;
   - the VAE.

   Together they are 10.0 GB.
3. **Voice: Kokoro-82M v1.0** (Apache-2.0) through kokoro-onnx 0.6.1 (MIT) on ONNX Runtime, on the CPU. Its
   pronunciation step uses phonemizer and espeak-ng (both GPL-3.0-or-later). They run unmodified, in the
   module's own process and environment. The app and the engine never link them.
4. **Video: Wan 2.2 TI2V 5B by default, plus two unverified models.** Wan 2.2 is Apache-2.0, which settles
   the plan's "verify Wan 2.2's licence". The two others are listed as **not verified**:
   - **Wan 2.2 I2V 14B as Q4_K_M GGUF** (QuantStack's quants, Apache-2.0), with the lightx2v 4-step LoRAs.
     It needs the ComfyUI-GGUF custom node (Apache-2.0), which installs with that model only.
   - **LTX-2.3 22B distilled fp8** with Gemma 3 12B as its text encoder (4-bit). Its LTX-2 Community License
     and the Gemma Terms of Use apply, and the person must tick "I accept" before the install.

   Their graphs are checked (valid API graphs, and every parameter's node input exists). They have never run.

### Proposed

5. **A module is a manifest, a lock per variant, and pinned files** (`ael-module/1`, [docs/modules.md](../modules.md)).
   - **Variants:** one hash-locked list of wheels per OS, CPU and accelerator, so an install resolves nothing.
   - **Fit rules:** rules tried in order against `ael doctor`'s profile. The first that matches picks the
     variant and says compatible, slow or unsupported, with the reason. Each model has its own rules.
   - **Who does what:** the engine reads manifests, decides the fit and the exact plan, and runs installed
     modules. The app installs, because it holds the downloader and the user-presence gate.
   - **Uninstall** is "delete `<data>/modules/<id>/`". Modules write nowhere else.
6. **Two runtimes.**
   - Speech, Voice and OCR are **jobs**: one process per call, JSON lines on stdin and stdout.
   - ComfyUI is a **server**: started when a call needs it, on 127.0.0.1 and a random port, and stopped 600 s
     after the last call, on Stop, or when the engine exits.

   Both kinds:
   - get an environment without secrets, with the Hugging Face offline variables set;
   - end at once, with their children, when a run is cancelled or times out.
7. **No token for ComfyUI (a deviation from section 5.1).** Section 5.1 asks every local server for its own
   token. ComfyUI has none to set, and AEL runs it unmodified (GPL-3.0). What limits it:
   - it listens on loopback only, on a random port;
   - it runs only while used, then the idle stop;
   - `--offline` (no partner nodes, and a strict CSP for its frontend);
   - `--disable-all-custom-nodes` except the one pinned node;
   - no previews;
   - its own base and models folders;
   - ComfyUI's own Origin/Host check against web pages.

   *Proposed later:* a small custom node of AEL's own that adds a token check (an aiohttp middleware) before
   the server starts. This needs a spike against ComfyUI's startup order.
8. **ComfyUI for images and video.** The plan names it for video. Using it for images too means one server,
   one PyTorch environment and one GPU owner. Comfy-Org publishes repackaged weights and graphs for every
   model in the catalogue. ComfyUI offloads to RAM when VRAM is short, which is what makes the 5B fit 8 GB.
   *Not evaluated:* stable-diffusion.cpp (MIT, one binary, no PyTorch), which could make a much smaller CPU
   or Apple variant. It is worth a spike later.
9. **PyTorch 2.16.0 with `cu132` for NVIDIA, the CPU build otherwise, PyPI's build for Apple Silicon.**
   - An NVIDIA GPU with 6 GB or more but a driver older than CUDA 13 is **unsupported**, with "the NVIDIA
     driver is too old: install one for CUDA 13 (version 580 or later)". A slow CPU fallback could hide that a
     driver update fixes it.
   - **AMD (ROCm) is not built.** AMD GPUs run the CPU variant, marked slow with that reason. PyTorch's ROCm
     wheels are Linux only, and no AMD hardware was available to test.
   - **Intel Macs are unsupported** for ComfyUI: PyTorch no longer ships wheels for them.
   - **Apple Silicon** with 16 GB and macOS 14 is "Runs slowly, video not recommended", as the plan says.
10. **Speech through faster-whisper 1.2.1** (CTranslate2 4.9.5, MIT), with Whisper large-v3-turbo (default)
    and small, both MIT.
    - NVIDIA uses NVIDIA's CUDA 12 wheels and needs a driver for CUDA 12 and 4 GB; other computers use the CPU.
    - The runner decodes audio itself, the same way faster-whisper's `decode_audio` does, minus the removed
      argument. This keeps PyAV current rather than holding it back for one keyword.
11. **Packages.**
    - **What the locks leave out:** ComfyUI's lock drops the workflow templates and embedded docs (about
      450 MB). The graphs keep fp16 for the Wan 5B: loading it as fp8 did not speed up sampling on the 3070
      (4:05 against 3:37 for the same clip).
    - **Reproducible locks:** `uv pip compile --exclude-newer 2026-12-25T12:57:00Z`, so a re-run gives the
      same locks. CI checks them on Linux (`pin_modules.py --check --skip-files`).
12. **Python and uv for modules are separate from the Workspace's.** They are the same pinned versions
    (`catalog/runtimes.json`) but kept in `<data>/modules/.runtime/`, so removing a Workspace runtime cannot
    break a module.
13. **Downloads.** The downloader's allowlist adds:
    - `huggingface.co`, only for paths at a pinned commit (`/<owner>/<repo>/resolve/<40 hex>/`, and
      `/api/resolve-cache/models/<owner>/<repo>/<40 hex>/`, where Hugging Face redirects small files), and
      its `*.hf.co` CDN;
    - `codeload.github.com`, for GitHub source archives.

    Archives are tar.gz only. Every file is checked against its SHA-256 and size. Model files are kept
    across versions, and recorded once verified, so they are never fetched or hashed twice.
14. **Presence.** Installing, changing models, removing a module and opening a licence page each need a
    click or key press just before. A licence opens in the browser, which is an outward action.
15. **One model on the GPU at a time** (section 9).
    - A media job on a GPU variant waits for other media jobs and model calls, then asks loopback Ollama
      servers to unload everything (`keep_alive: 0`).
    - Model calls wait for the job to finish. Before one starts, an idle ComfyUI is asked to free its memory.
    - Remote servers are never contacted for this.
16. **Progress.** `capability_progress` events (`node`, `fraction` 0–1 or null, `message`), at most two a
    second. The run page shows the newest one under the running step, as a bar.
17. **The Linux OCR module.** The app installs it like any other module. The engine uses it when it is
    installed (`AEL_OCR=module` forces it), and RapidOCR in the engine's own environment otherwise.

## As built (2026-12-25)

Built as decided above, with these details:

- **The Modules screen.** It has a rail item (`#/modules`) after Packs rather than a panel inside Setup's
  machine profile. The screen starts with the machine summary, which the plan's "on the machine profile"
  asks for.
- **Sizes.** On Linux with NVIDIA, ComfyUI's packages are 3.43 GB and on Windows with NVIDIA 2.54 GB. Without
  NVIDIA they are 0.52 GB on Linux and 0.41 GB on Windows, and 0.29 GB on Apple Silicon.
- **The LTX-2.3 licence.** Its name on the card reads "LTX-2 Community License, and the Gemma Terms of Use for
  its text encoder". The licence button opens the LTX-2 licence. The Gemma terms link is in the manifest
  (`licence.also`), but the screen does not show it yet.
- **The acceptance run.** The real install test on the dev box installed Images and video, made a 1024²
  picture with Z-Image-Turbo, then made a two-second clip from it with Wan 2.2 5B through an AEL workflow.
  The workflow ran within its grants. It also covered installing again with nothing downloaded twice, and
  removing. Voice, Speech and OCR passed the same test.
- **CI.** A `modules` job installs Voice and Speech (whisper-small) for real on Ubuntu, Windows and Intel
  macOS, and OCR on Ubuntu, then runs a workflow with each.

## Trade-offs

- **The ComfyUI server is open on this computer while it runs.** Any program on the computer that finds the
  port can queue graphs with ComfyUI's built-in nodes, upload images to its input folder, and read its
  outputs:
  - Programs of the same person can already read AEL's data folder.
  - The new exposure is to other accounts on a shared computer, and to DNS rebinding from a web page (a
    hostname that resolves to 127.0.0.1 passes ComfyUI's Origin/Host check).

  Both need the random port while the server runs, at most 10 minutes after the last call. The token node of
  item 7 would close both.
- **Size.** PyTorch with CUDA makes the NVIDIA ComfyUI install 3.4 GB before any model. The models add 10 to
  39 GB each.
- **Old NVIDIA drivers** get a message, not a fallback. A person who cannot update the driver cannot use
  ComfyUI on the GPU.
- **Unverified models are offered.** The person sees "Not verified" and the reason. A failure shows up only
  at run time, as ComfyUI's error.
- **GPL-3.0 parts** (ComfyUI, phonemizer, espeak-ng) are downloaded on request and run as separate,
  unmodified programs. AEL does not ship them in the app.

## Not built in M8

- AMD GPUs (ROCm) and Intel GPUs (XPU).
- A token for ComfyUI (item 7).
- The Gemma terms link on the card.
- A setting for ComfyUI's idle stop (600 s, from the manifest).
- Real installs of ComfyUI on Windows and on Apple Silicon. The Windows and macOS CI jobs install Voice and
  Speech only; ComfyUI there is checked through its locks and fits.
- Running the Wan 2.2 14B GGUF and LTX-2.3 models.

## Sources

- ComfyUI v0.50.0, GPL-3.0: https://github.com/Comfy-Org/ComfyUI (LICENSE; `server.py`
  `create_origin_only_middleware`; `comfy/cli_args.py` `--offline`). Archive
  `v0.50.0.tar.gz`, SHA-256 `c191c43fdf60f400…` (in `modules/comfyui/module.json`), 13,270,364 bytes.
- ComfyUI-GGUF, Apache-2.0: https://github.com/city96/ComfyUI-GGUF, commit `6ea2651e7df66d7585f6ffee804b20e92fb38b8a`.
- Model licences, from each Hugging Face repository's card (checked 2026-12-25):
  - `Wan-AI/Wan2.2-TI2V-5B`, `Wan-AI/Wan2.2-I2V-A14B`, `Comfy-Org/Wan-2.2`, `QuantStack/Wan2.2-I2V-A14B-GGUF`:
    apache-2.0;
  - `Tongyi-MAI/Z-Image-Turbo`, `Comfy-Org/Z-Image-Turbo`, `hexgrad/Kokoro-82M`: apache-2.0;
  - `Systran/faster-whisper-small`, `dropbox-dash/faster-whisper-large-v3-turbo`: mit;
  - `Lightricks/LTX-2.3-fp8`, `Comfy-Org/ltx-2`: ltx-2-community-license-agreement
    (https://github.com/Lightricks/LTX-2/blob/main/LICENSE-2); Gemma Terms of Use: https://ai.google.dev/gemma/terms.
- Pinned commits and every file's SHA-256 and size: `modules/*/module.json`. Package versions and hashes:
  `modules/*/locks/*.txt`.
- PyTorch 2.16.0 wheels: https://download.pytorch.org/whl/torch/ (the builds listed for cp312, checked
  2026-12-25), https://download.pytorch.org/whl/cu132 and https://download.pytorch.org/whl/cpu.
