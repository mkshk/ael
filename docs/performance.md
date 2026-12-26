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

The memory is the sum of each process's resident memory (its working set on Windows): Electron's
main process, its renderer, GPU and utility processes (and on Linux its zygote processes), and the
engine. Pages that several of Chromium's processes share count once for each, so the sum overstates
what AEL takes from the system. Chromium's own figure for its processes (`app.getAppMetrics()`) is
reported next to it.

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
performance (linux-x64): first screen 636 ms, engine ready 649 ms, idle memory 632 MB (engine 42 MB, Electron 479 MB) in 7 processes
```

A failing budget fails the test. On the Intel macOS runner only the memory is enforced: the whole
end-to-end step runs about 4 times slower there, with stalls (`app/playwright.config.ts`).
`AEL_PERF_REPORT_ONLY=1` measures without enforcing.

The test runs after other tests have started the app, so the system's file cache is warm. The first
launch after installing or restarting the computer is slower: macOS checks an app's signature on its
first launch (longer for an unsigned app), and Windows Defender scans a new program.

## Measured in M10

| Where | First screen | Engine ready | Memory at idle | Of which the engine |
|---|---|---|---|---|
| Linux (WSL2, the development machine, 16 threads) | 0.6–0.8 s | 0.6–0.8 s | 629–632 MB | 42 MB |

The renderer takes about 140 MB of that, the main process about 180 MB, the GPU process 75 MB and
the network utility process 80 MB.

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
