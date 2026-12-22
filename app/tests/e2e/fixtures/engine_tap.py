"""Test fixture: runs the real engine and tells the test how to reach it.

Used only as AEL_ENGINE_COMMAND by the end-to-end tests and scripts/demo.mjs, which run an
unpackaged app (a packaged app ignores AEL_ENGINE_COMMAND and runs its bundled engine).

    python engine_tap.py TAP_FILE -- <engine command> serve --data-dir DIR --tokens-stdin

It reads the tokens line the app writes on stdin and passes it on to the engine. Once the
engine reports ready, it writes {"url", "app"} to TAP_FILE: the engine's address and the
*app* token, so a test can start runs the way another client would. It never writes the
presence token, so a test can decide an approval only by clicking in the app, like a person.
It forwards the rest of stdin, so the engine still stops when the app closes it, and exits
with the engine's exit code.
"""
import json
import os
import subprocess
import sys
import threading


def main() -> int:
    tap_file = sys.argv[1]
    if sys.argv[2] != "--":
        raise SystemExit("usage: engine_tap.py TAP_FILE -- COMMAND...")
    command = sys.argv[3:]
    line = sys.stdin.buffer.readline()
    tokens = json.loads(line)
    child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    child.stdin.write(line)
    child.stdin.flush()

    def pump() -> None:
        try:
            while True:
                chunk = os.read(sys.stdin.fileno(), 65536)
                if not chunk:
                    break
                child.stdin.write(chunk)
                child.stdin.flush()
        except OSError:
            pass
        finally:
            try:
                child.stdin.close()
            except OSError:
                pass

    threading.Thread(target=pump, daemon=True).start()

    first = child.stdout.readline()
    sys.stdout.buffer.write(first)
    sys.stdout.buffer.flush()
    try:
        ready = json.loads(first)
        partial = tap_file + ".partial"
        with open(partial, "w", encoding="utf-8") as f:
            json.dump({"url": ready["url"], "app": tokens["app"]}, f)
        os.replace(partial, tap_file)
    except (ValueError, KeyError, OSError) as exc:
        print(f"engine_tap: no ready line to tap ({exc})", file=sys.stderr)

    while True:
        chunk = child.stdout.read1(65536)
        if not chunk:
            break
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
    return child.wait()


if __name__ == "__main__":
    sys.exit(main())
