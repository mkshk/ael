# Performance

How fast AEL starts, how much memory it takes while idle, and how it shares the GPU with other
programs. The budgets are checked by `app/tests/e2e/performance.spec.ts` on every CI run; the
decision is [0018](decisions/0018-m10-hardening.md).

## Budgets

On a computer with 4 cores, 8 GB of memory and an SSD:

| What | Budget | Measured from |
|---|---|---|
| The first screen | 4 s | starting the program to the main screen drawn (the rail visible) |
| The engine ready | 10 s | starting the program to the engine answering |
| Memory at idle | 800 MB | every process AEL started, 30 seconds after the engine is ready |

The memory counts every process AEL started: Electron's main process, its renderer, GPU and utility
processes (and on Linux its zygote processes), and the engine. Each system has its own measure:

- **Linux:** the proportional set size (PSS) of each process. A page that several processes share
  counts in part in each, so a shared page counts once in all. Chromium's processes share much of
  their memory, and adding up resident sizes would count it several times: on the Ubuntu runner, 804
  to 812 MB against the budget, about 200 MB of it in the zygote processes alone.
- **macOS:** the resident size, as `ps` reports it.
- **Windows:** the working set.

The figures are therefore not comparable from one system to another. The test also reports the plain
sum of resident sizes on every system, and Chromium's own figure for its processes
(`app.getAppMetrics()`).

Not in the budget, because they start only when needed or depend on the person's choices:

- **Models.** AEL's Ollama starts with the app once it is set up. With no model loaded it took
  23 MB on Linux in M10. A loaded model takes about its file's size in memory (on the GPU, if there
  is one), and Ollama keeps it loaded for 5 minutes after its last use: Ollama's default
  ([FAQ](https://docs.ollama.com/faq)). AEL sets neither `OLLAMA_KEEP_ALIVE` nor `keep_alive`.
- **The Workspace's editor server**, started when the Workspace opens.
- **PostgreSQL**, for people who chose it in setup (the default run store is SQLite).
- **Modules** (speech, voice, images and video, OCR), each started for its job or while its server
  runs.

## How it is measured

The end-to-end test starts the built app on a new data folder with setup skipped, so the engine
runs and no model does. It times the first screen and the engine from just before starting the
program, waits 30 seconds on the main process's clock, then adds up the memory of the main
process and every process below it. The figures go to
`app/test-results/performance/<platform>.json`, with each process and its role, and to the test's
output:

```
performance (linux-x64): first screen 681 ms, engine ready 689 ms, idle memory 326 MB (engine 38 MB, Electron 477 MB; resident sizes add up to 631 MB) in 7 processes
```

A failing budget fails the test. On the Intel macOS runner only the memory is enforced: the whole
end-to-end step runs about 4 times slower there, with stalls (`app/playwright.config.ts`).
`AEL_PERF_REPORT_ONLY=1` measures without enforcing.

The test runs after other tests have started the app, so the system's file cache is warm. The first
launch after installing or restarting the computer is slower: macOS checks an app's signature on its
first launch (longer for an unsigned app), and Windows Defender scans a new program.

## Measured in M10

| Where | First screen | Engine ready | Memory at idle (the system's measure) | Resident sizes added up | Of which the engine |
|---|---|---|---|---|---|
| Linux (WSL2, the development machine, 16 threads) | 0.7 s | 0.7 s | 326 MB (PSS) | 631 MB | 38 MB |
| Ubuntu runner (CI) | 0.7–1.1 s | 0.7–1.1 s | 158–160 MB (PSS) | 802–812 MB | 29 MB |
| Windows runner (CI) | 0.8–1.9 s | 0.8–1.9 s | 553–571 MB (working set) | 553–571 MB | 58–61 MB |
| Intel macOS runner (CI) | 3.1–5.1 s | 4.0–5.2 s | 387–393 MB (resident) | 387–393 MB | 38 MB |

Each row gives the range over this PR's three CI runs (PSS on Ubuntu from the last two). The Intel
macOS runner took 4.4 and 5.1 s to the first screen in two of them, over the budget; its times are
not enforced (above). Most of the gap between Linux and
the others is the measure: the pages of Electron's own program, which all its processes share,
count once on Linux and once for each process elsewhere.

On every system the browser (main) process and the renderer take the most: about 150 to 215 MB and
120 to 155 MB of resident memory.

## The GPU

Models, the vision model behind computer use, and the media modules share the GPU. Built in M8
([modules.md, "One model at a time on the GPU"](modules.md#one-model-at-a-time-on-the-gpu)):

- A media job (images, video, speech on the GPU) holds the GPU alone: it waits until no other media
  job and no model call is running in the engine, then asks the local Ollama servers in the policy
  to unload every model.
- A model call that starts meanwhile waits for the media job to finish.
- Before a model call, an idle ComfyUI that still holds a model is asked to free its memory.
- Jobs on the CPU (voice, OCR, speech on the CPU) do not take the GPU.

Between models, Ollama decides ([its FAQ](https://docs.ollama.com/faq)): when a new model does not
fit in the free memory, its requests wait until models that have gone idle are unloaded, and a model
can be loaded partly on the GPU and partly in system memory (`ollama ps` shows, for example,
"48%/52% CPU/GPU"), which is slower. AEL does not see other programs' use of the GPU (a game,
another AI tool); how AEL behaves next to them was not measured in M10.
