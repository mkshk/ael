"""A stand-in for a `job` module's runner in tests (ael.modules.jobs): reads one JSON request on stdin and
answers in JSON lines, as modules/speech/runner.py and the others do. Standard library only."""
import json
import os
import sys
import time


def say(**event):
    print(json.dumps(event), flush=True)


request = json.loads(sys.stdin.read())
op = request.get("op")
if op == "speak":
    if request["text"] == "fail":
        say(event="error", type="VoiceFailed", message="no such voice")
        sys.exit(1)
    say(event="progress", fraction=0.5, message="Speaking")
    with open(request["out"], "wb") as f:
        f.write(b"RIFF\x24\x00\x00\x00WAVEfmt ")
    say(event="result", value={"duration_s": 1.5, "voice": request.get("voice") or "af_heart"})
elif op == "transcribe":
    say(event="log", message="loaded " + str(request["model"].get("id")))
    say(event="progress", fraction=0.25, message="Transcribing")
    print("a line that is not JSON", flush=True)
    say(event="result", value={"text": "hello there", "language": "en", "duration_s": 2.0,
                               "segments": [{"start": 0, "end": 2, "text": "hello there"}],
                               "device": request["device"], "models_dir": request["models_dir"],
                               "home": os.environ.get("AEL_MODULE_HOME"),
                               "secret": os.environ.get("AEL_TEST_SECRET"),
                               "offline": os.environ.get("HF_HUB_OFFLINE")})
elif op == "sleep":
    with open(request["pidfile"], "w") as f:
        f.write(str(os.getpid()))
    time.sleep(60)
elif op == "crash":
    print("not json", flush=True)
    sys.stderr.write("Traceback (most recent call last):\nRuntimeError: boom\n")
    sys.exit(3)
elif op == "image":  # the OCR module
    say(event="result", value=["text from " + os.path.basename(request["path"])])
else:
    say(event="error", type="BadRequest", message=f"unknown op {op!r}")
    sys.exit(2)
