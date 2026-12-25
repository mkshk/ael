"""A stand-in for ComfyUI in tests (ael.modules.comfy and ael.modules.servers): the HTTP routes and websocket
events AEL uses, on 127.0.0.1. Standard library only.

- `POST /api/prompt` queues a graph: it reports `executing` for each node, two `progress` steps, writes a file
  for the save node (`<work>/output/<prefix>_00001_.png` or `.mp4`) and sends `execution_success`.
  A graph whose text holds FAIL ends in `execution_error` (out of memory); SLOW waits until `/api/interrupt`;
  REFUSE is refused with ComfyUI's 400 body.
- Every request is appended to `<work>/requests.jsonl` for the test to read.
"""
import argparse
import base64
import hashlib
import json
import queue
import socketserver
import struct
import threading
import uuid
from pathlib import Path

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, required=True)
parser.add_argument("--work", required=True)
args = parser.parse_args()
work = Path(args.work)
(work / "output").mkdir(parents=True, exist_ok=True)
clients: dict = {}
history: dict = {}
interrupted = threading.Event()
lock = threading.Lock()


def record(kind, data):
    with lock, open(work / "requests.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps({"kind": kind, "data": data}) + "\n")


def frame(text):
    data = text.encode()
    n = len(data)
    if n < 126:
        head = bytes([0x81, n])
    elif n < 1 << 16:
        head = bytes([0x81, 126]) + struct.pack("!H", n)
    else:
        head = bytes([0x81, 127]) + struct.pack("!Q", n)
    return head + data


def run(prompt_id, graph, client):
    q = clients.get(client)

    def send(event):
        if q is not None:
            q.put(json.dumps(event))

    text = json.dumps(graph)
    for node_id, node in graph.items():
        send({"type": "executing", "data": {"node": node_id, "prompt_id": prompt_id}})
        if node["class_type"] != "KSampler":
            continue
        if "FAIL" in text:
            send({"type": "execution_error", "data": {
                "prompt_id": prompt_id, "node_type": "KSampler",
                "exception_message": "CUDA out of memory. Tried to allocate 2 GiB"}})
            return
        if "SLOW" in text:
            send({"type": "progress", "data": {"value": 1, "max": 4, "prompt_id": prompt_id}})
            interrupted.wait(60)
            send({"type": "execution_interrupted", "data": {"prompt_id": prompt_id}})
            return
        for step in (1, 2):
            send({"type": "progress", "data": {"value": step, "max": 2, "prompt_id": prompt_id}})
    save = next(n for n, node in graph.items() if node["class_type"] in ("SaveImage", "SaveVideo"))
    node = graph[save]
    sub, _, name = node["inputs"]["filename_prefix"].rpartition("/")
    if node["class_type"] == "SaveImage":
        ext, content = ".png", b"\x89PNG\r\n\x1a\nfake image"
    else:
        ext, content = ".mp4", b"\x00\x00\x00\x18ftypisomfake video"
    filename = f"{name}_00001_{ext}"
    (work / "output" / sub).mkdir(parents=True, exist_ok=True)
    (work / "output" / sub / filename).write_bytes(content)
    history[prompt_id] = {"outputs": {save: {"images": [{"filename": filename, "subfolder": sub, "type": "output"}],
                                             "animated": [True]}}}
    send({"type": "execution_success", "data": {"prompt_id": prompt_id}})


class Handler(socketserver.StreamRequestHandler):
    def reply(self, status, data):
        body = json.dumps(data).encode()
        self.wfile.write(f"HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\n"
                         "Connection: close\r\n\r\n".encode() + body)

    def handle(self):
        line = self.rfile.readline().decode("latin-1").strip()
        if not line:
            return
        method, target, _ = line.split(" ", 2)
        headers = {}
        while True:
            h = self.rfile.readline().decode("latin-1").strip()
            if not h:
                break
            k, _, v = h.partition(":")
            headers[k.strip().lower()] = v.strip()
        body = self.rfile.read(int(headers.get("content-length") or 0))
        path, _, query = target.partition("?")
        if path == "/ws":
            client = dict(kv.split("=", 1) for kv in query.split("&") if "=" in kv).get("clientId", "")
            q = clients.setdefault(client, queue.Queue())
            accept = base64.b64encode(hashlib.sha1((headers["sec-websocket-key"] + GUID).encode()).digest()).decode()
            self.wfile.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                              f"Sec-WebSocket-Accept: {accept}\r\n\r\n").encode())
            self.wfile.write(frame(json.dumps({"type": "status", "data": {"sid": client}})))
            self.wfile.write(bytes([0x89, 0]))  # a ping: the client answers and goes on
            self.wfile.write(bytes([0x82, 3]) + b"\x00\x00\x01")  # a binary preview: ignored
            self.wfile.flush()
            while True:
                try:
                    message = q.get(timeout=120)
                except queue.Empty:
                    return
                try:
                    self.wfile.write(frame(message))
                    self.wfile.flush()
                except OSError:
                    return
        data = json.loads(body) if body else None
        if method == "GET" and path == "/api/system_stats":
            return self.reply(200, {"system": {"comfyui_version": "fake"}})
        if method == "POST" and path == "/api/prompt":
            record("prompt", data)
            if "REFUSE" in json.dumps(data["prompt"]):
                return self.reply(400, {"error": {"message": "Prompt outputs failed validation"},
                                        "node_errors": {"1": {"class_type": "KSampler", "errors": [
                                            {"message": "Value not in list", "details": "sampler_name: nope"}]}}})
            prompt_id = uuid.uuid4().hex
            threading.Thread(target=run, args=(prompt_id, data["prompt"], data.get("client_id")), daemon=True).start()
            return self.reply(200, {"prompt_id": prompt_id, "number": 1})
        if method == "GET" and path.startswith("/api/history/"):
            prompt_id = path.rsplit("/", 1)[1]
            return self.reply(200, {prompt_id: history[prompt_id]} if prompt_id in history else {})
        if method == "POST" and path in ("/api/interrupt", "/api/queue", "/api/free"):
            record(path.rsplit("/", 1)[1], data)
            if path == "/api/interrupt":
                interrupted.set()
            return self.reply(200, {})
        return self.reply(404, {"error": "not found"})


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True


Server(("127.0.0.1", args.port), Handler).serve_forever()
