"""Speech to text for AEL: Whisper through faster-whisper (MIT) on CTranslate2 (MIT), in this module's own
Python environment. One call per process; the protocol is in the engine's ael/modules/jobs.py.

Request: {"op": "transcribe", "audio": path, "language": "en" or null, "model": {"id": ..., "options": {}},
          "models_dir": path, "device": "nvidia" or "cpu"}
Result:  {"text", "language", "duration_s", "segments": [{"start", "end", "text"}]}

Nothing is downloaded: the model is read from models_dir/<model id>, and the process runs with the Hugging Face
libraries told to stay offline.
"""
import ctypes
import glob
import json
import os
import site
import sys


def emit(**event):
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def nvidia_libraries():
    """NVIDIA's cuBLAS and cuDNN wheels keep their libraries in site-packages/nvidia/*/lib (bin on Windows),
    where CTranslate2 does not look: load them first (Linux) or add their folder (Windows)."""
    folders = []
    for root in site.getsitepackages():
        folders.extend(sorted(glob.glob(os.path.join(root, "nvidia", "*", "bin" if os.name == "nt" else "lib"))))
    if os.name == "nt":
        for folder in folders:
            os.add_dll_directory(folder)
            os.environ["PATH"] = folder + os.pathsep + os.environ.get("PATH", "")
        return
    pending = [so for folder in folders for so in sorted(glob.glob(os.path.join(folder, "lib*.so*")))]
    while pending:  # a library loads once the ones it needs are in: repeat until nothing more loads
        left = []
        for so in pending:
            try:
                ctypes.CDLL(so, mode=ctypes.RTLD_GLOBAL)
            except OSError:
                left.append(so)
        if len(left) == len(pending):
            break
        pending = left


def load(path, device):
    from faster_whisper import WhisperModel

    if device == "cuda":
        try:
            return WhisperModel(path, device="cuda", compute_type="float16", local_files_only=True), "cuda"
        except Exception as exc:  # no usable CUDA after all: the CPU still works
            emit(event="log", message=f"the GPU could not be used ({str(exc)[:200]}); transcribing on the CPU")
    return WhisperModel(path, device="cpu", compute_type="int8", local_files_only=True), "cpu"


def decode(path, rate=16000):
    """The recording as 16 kHz mono float32 samples. faster-whisper's own decode_audio passes PyAV an argument
    (metadata_errors) that PyAV 15 and later no longer take; these are its steps without it."""
    import gc
    import itertools

    import av
    import numpy as np

    resampler = av.audio.resampler.AudioResampler(format="s16", layout="mono", rate=rate)
    fifo = av.audio.fifo.AudioFifo()
    chunks = []

    def frames(container):
        iterator = container.decode(audio=0)
        while True:
            try:
                yield next(iterator)
            except StopIteration:
                return
            except av.error.InvalidDataError:  # a damaged frame: skip it, as faster-whisper does
                continue

    with av.open(path, mode="r") as container:
        for frame in itertools.chain(frames(container), [None]):
            if frame is not None:
                frame.pts = None
                fifo.write(frame)
                if fifo.samples < 500000:
                    continue
            if fifo.samples:
                for out in resampler.resample(fifo.read()):
                    chunks.append(out.to_ndarray().reshape(-1))
        for out in resampler.resample(None):
            chunks.append(out.to_ndarray().reshape(-1))
    del resampler
    gc.collect()
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32) / 32768.0


def main():
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    if request.get("op") != "transcribe":
        emit(event="error", type="InputError", message=f"unknown operation {request.get('op')!r}")
        return 1
    model_id = (request.get("model") or {}).get("id") or "whisper-large-v3-turbo"
    path = os.path.join(request["models_dir"], model_id)
    if not os.path.isfile(os.path.join(path, "model.bin")):
        emit(event="error", type="ModuleUnavailable",
             message=f"the model {model_id} is missing from the Speech to text module: install it again")
        return 1
    device = "cuda" if request.get("device") == "nvidia" else "cpu"
    if device == "cuda":
        nvidia_libraries()
    emit(event="progress", fraction=None, message="Loading the model")
    model, used = load(path, device)
    emit(event="progress", fraction=0.0, message="Transcribing" + (" on the GPU" if used == "cuda" else ""))
    try:
        audio = decode(request["audio"])
        segments, info = model.transcribe(audio, language=request.get("language") or None,
                                          vad_filter=True, beam_size=5)
        duration = float(info.duration or 0)
        found, texts = [], []
        for s in segments:
            text = s.text.strip()
            found.append({"start": round(float(s.start), 2), "end": round(float(s.end), 2), "text": text})
            if text:
                texts.append(text)
            if duration > 0:
                emit(event="progress", fraction=round(min(1.0, float(s.end) / duration), 3), message="Transcribing")
    except Exception as exc:  # PyAV cannot decode it, or the model fails: say so
        emit(event="error", type="ModuleFailed", message=f"could not transcribe {os.path.basename(request['audio'])}: "
                                                          f"{str(exc)[:500]}")
        return 1
    emit(event="result", value={"text": " ".join(texts), "language": info.language or "", "duration_s": duration,
                                "segments": found})
    return 0


if __name__ == "__main__":
    sys.exit(main())
