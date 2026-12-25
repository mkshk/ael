"""Text to speech for AEL: Kokoro-82M (Apache-2.0) through kokoro-onnx (MIT) on ONNX Runtime, in this module's
own Python environment. Pronunciation comes from espeak-ng (GPL-3.0), which kokoro-onnx loads through
espeakng-loader and phonemizer, unmodified, in this process. One call per process; the protocol is in the
engine's ael/modules/jobs.py.

Request: {"op": "speak", "text": ..., "voice": "af_heart" or null, "speed": 1.0, "out": path.wav,
          "model": {"id": ..., "options": {}}, "models_dir": path, "device": "cpu"}
Result:  {"duration_s", "voice"}
"""
import json
import os
import re
import sys
import wave

DEFAULT_VOICE = "af_heart"
# the first letter of a Kokoro voice is its language; espeak-ng's name for it
LANGUAGES = {"a": "en-us", "b": "en-gb", "e": "es", "f": "fr-fr", "h": "hi", "i": "it", "p": "pt-br", "j": "ja",
             "z": "cmn"}
MAX_PIECE = 400  # characters per piece; Kokoro reads a few hundred phonemes at a time


def emit(**event):
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def pieces(text):
    """Sentences, joined up to MAX_PIECE characters; a longer sentence is cut at commas, then at spaces."""
    out, current = [], ""
    for sentence in re.split(r"(?<=[.!?;:])\s+|\n{2,}", text.strip()):
        sentence = " ".join(sentence.split())
        while len(sentence) > MAX_PIECE:
            cut = max(sentence.rfind(", ", 0, MAX_PIECE), sentence.rfind(" ", 0, MAX_PIECE))
            cut = cut if cut > 0 else MAX_PIECE
            out.append(sentence[:cut + 1].strip())
            sentence = sentence[cut + 1:].strip()
        if current and len(current) + 1 + len(sentence) > MAX_PIECE:
            out.append(current)
            current = sentence
        else:
            current = f"{current} {sentence}".strip()
    if current:
        out.append(current)
    return [p for p in out if p]


def main():
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    if request.get("op") != "speak":
        emit(event="error", type="InputError", message=f"unknown operation {request.get('op')!r}")
        return 1
    model = request.get("model") or {}
    options = model.get("options") or {}
    folder = os.path.join(request["models_dir"], model.get("id") or "kokoro-82m")
    onnx = os.path.join(folder, options.get("onnx", "kokoro-v1.0.onnx"))
    voices = os.path.join(folder, options.get("voices", "voices-v1.0.bin"))
    if not (os.path.isfile(onnx) and os.path.isfile(voices)):
        emit(event="error", type="ModuleUnavailable", message="Kokoro's files are missing from the Voice module: "
                                                              "install it again")
        return 1
    emit(event="progress", fraction=None, message="Loading the voice")
    import numpy as np
    from kokoro_onnx import Kokoro

    kokoro = Kokoro(onnx, voices)
    voice = request.get("voice") or DEFAULT_VOICE
    if voice not in set(kokoro.get_voices()):
        emit(event="error", type="InputError",
             message=f"no voice {voice!r}; Kokoro has {', '.join(sorted(kokoro.get_voices()))}")
        return 1
    language = LANGUAGES.get(voice[0], "en-us")
    parts = pieces(request["text"])
    audio, rate = [], 24000
    for i, piece in enumerate(parts):
        samples, rate = kokoro.create(piece, voice=voice, speed=float(request.get("speed") or 1.0), lang=language)
        audio.append(samples)
        audio.append(np.zeros(int(rate * 0.25), dtype=samples.dtype))  # a short pause between pieces
        emit(event="progress", fraction=round((i + 1) / len(parts), 3), message="Speaking")
    data = np.concatenate(audio) if audio else np.zeros(0, dtype=np.float32)
    pcm = (np.clip(data, -1.0, 1.0) * 32767).astype("<i2")
    with wave.open(request["out"], "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(pcm.tobytes())
    emit(event="result", value={"duration_s": round(len(pcm) / rate, 2), "voice": voice})
    return 0


if __name__ == "__main__":
    sys.exit(main())
