# `ael doctor`: what this machine can run

`ael doctor` reports what is in the machine and picks a hardware tier, T0 to T3. The desktop
app's setup wizard uses the tier to choose its models (desktop plan, sections 9 and M3). The
engine serves the same report at `GET /v1/doctor` ([SERVE.md](SERVE.md)).

```
ael doctor [--json] [--data-dir DIR] [--ollama URL]...
```

| Option | Meaning |
|---|---|
| `--json` | print the report as JSON (below) instead of text |
| `--data-dir DIR` | report free disk where DIR is; default `$AEL_DATA_DIR`, else the current folder |
| `--ollama URL` | also look for an Ollama server at URL (repeatable). Loopback addresses only |

The text form, on the development machine (WSL2 on Windows 11):

```
System   Ubuntu 24.04.5 LTS (WSL), x64
CPU      AMD Ryzen 9 5900HS with Radeon Graphics: 8 cores, 16 threads, AVX2
Memory   14.6 GB total, 11.3 GB available
Disk     769.1 GB free of 1006.9 GB at /home/xeno/ael/.data
GPU      NVIDIA GeForce RTX 3070 Laptop GPU: 8.0 GB VRAM, driver 592.00, CUDA 13.1
Docker   running, 29.10.2
Podman   not found
Display  Wayland (with X11 apps through XWayland)
Ollama   0.40.25 at http://127.0.0.1:11435: 7 models
Tier     T1: NVIDIA GeForce RTX 3070 Laptop GPU with 8.0 GB of VRAM (NVIDIA or AMD with 6–11 GB, or Apple Silicon with 16–31 GB)
```

The text form shows sizes in binary units (1 GB = 1024³ bytes), as the operating system does.
The JSON gives bytes.

## What it looks at

Everything it does is read-only and needs no admin rights:

- **Linux:** `/proc/cpuinfo`, `/proc/meminfo`, `/etc/os-release`, `WSL_DISTRO_NAME` and the kernel
  name (WSL), and `WAYLAND_DISPLAY` and `DISPLAY` (the display server).
- **Windows:** the registry, for the Windows version, the CPU, and display adapters with their
  memory (`HardwareInformation.qwMemorySize`). The OS reports memory and free disk.
- **macOS:** `sysctl`, `vm_stat` and `system_profiler SPDisplaysDataType`. On Apple Silicon the
  GPU shares memory with the CPU, so the tier counts unified memory. It also tells a Rosetta
  translated process (the Intel build on Apple Silicon) from a native one.
- **GPUs:** `nvidia-smi -q -x` for NVIDIA (name, VRAM, driver, CUDA version) and
  `rocm-smi --showproductname --showmeminfo vram --json` for AMD on Linux. Each runs only if it is
  installed, with a timeout of a few seconds (10 for the GPU tools, 15 for `system_profiler`).
- **Containers:** `docker version` and `podman --version`, for later milestones.
- **Ollama:** the `ollama` binary on `PATH`, and the servers at `http://127.0.0.1:11434`,
  `OLLAMA_HOST` and each `--ollama` URL: their version (`/api/version`) and models
  (`/api/tags`). Only loopback addresses are contacted. An `OLLAMA_HOST` on another machine
  is listed under `not_probed`, never asked.

A probe that fails is left out of the report, with a warning where it matters (for example
`nvidia-smi is installed but did not answer`). The report never fails as a whole.

## The tiers

| Tier | Discrete GPU (NVIDIA or AMD) | Apple Silicon (unified memory) |
|---|---|---|
| T0 | none Ollama can use, or under 6 GB | under 16 GB |
| T1 | 6–11 GB | 16–31 GB |
| T2 | 12–23 GB | 32–63 GB |
| T3 | 24 GB or more | 64 GB or more |

- Cards report a little under their marketing size, so each floor sits half a GiB lower
  (an "8 GB" card that reports 7.9 GiB is T1).
- With several GPUs, the one with the most VRAM decides.
- Intel and integrated GPUs, and Intel Macs, do not count: Ollama runs on the CPU there.
- `tier.reason` says which device decided and why.

The optional modules ([docs/modules.md](../../docs/modules.md)) read the same report, with their own fit rules
in place of the tiers: OS and CPU, accelerator, VRAM, unified memory, RAM, the CUDA version the NVIDIA driver
supports, and the macOS version. `ael modules` prints the result.

## The JSON

`schema` is `ael-doctor/1`. A change that removes or renames a field changes the schema.
Sizes are bytes. A value the probe could not find is `null`.

| Field | Contents |
|---|---|
| `os` | `{system, arch, kernel, name, version, wsl}`; on macOS also `translated` (Rosetta) |
| `cpu` | `{model, cores, threads, avx2}` |
| `memory` | `{total_bytes, available_bytes}` |
| `disk` | `{path, total_bytes, free_bytes}` for the data folder (or its nearest existing parent) |
| `gpus` | `[{vendor, name, vram_bytes, driver, cuda, architecture, usable, source, note?}]`. `usable` means Ollama can run models on it |
| `apple` | `{chip, unified_memory_bytes, gpu_cores, metal}` on Apple Silicon, else `null` |
| `containers` | `{docker: {present, running, version}, podman: {present, version}}` |
| `display` | `{server}`: `wayland` (with `xwayland`), `x11`, `quartz`, `windows` or `none` |
| `ollama` | `{binary, servers: [{url, source, version, models: [{name, size_bytes, digest}]}], not_probed: [url]}` |
| `tier` | `{id, level, accelerator, memory_bytes, reason, describe}` |
| `warnings` | sentences about limits: little memory or disk, no AVX2, Rosetta, a GPU tool that did not answer |
| `took_ms` | how long the probe took |

## Tests

`engine/tests/test_doctor.py` runs the probe against a fake host for each OS, with recorded
tool output in `engine/tests/fixtures/doctor/`. The fixtures are anonymised: the GPU UUID is
zeroed and the serial removed. One test runs the real probe on the machine it runs on, so CI
runs it on Linux, Windows and macOS (Intel).
