"""Images and video through ComfyUI (a `server` module): build the graph, queue it, follow it, collect the files.

The module ships each model's graphs in ComfyUI's API format (`modules/comfyui/workflows/*.json`) and the
manifest says which node inputs each parameter sets (`models[].workflows[capability].params`). A call:

1. starts ComfyUI if it is not running (ael.modules.servers);
2. copies an input image into ComfyUI's input folder under a name of its own;
3. sets the parameters, and the save nodes' file prefix to `ael/<job id>`;
4. opens ComfyUI's websocket (`/ws?clientId=`) and queues the graph (`POST /api/prompt`);
5. turns ComfyUI's events into progress (`executing`, `progress`) until `execution_success`, or fails on
   `execution_error` / `execution_interrupted`;
6. reads `/api/history/<prompt id>` for the files written, and returns their paths in the output folder.

Cancelling the call interrupts ComfyUI (`POST /api/interrupt`) and removes the job from its queue. The websocket
client is the smallest that ComfyUI needs (RFC 6455: text, binary, ping and close frames; no extensions).
"""
from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import json
import os
import random
import shutil
import struct
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable

from .jobs import ModuleFailed, track
from .servers import POOL

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
RECV_IDLE_S = 600  # no event at all for this long: ComfyUI is stuck
STAGES = {"UNETLoader": "Loading the model", "UnetLoaderGGUF": "Loading the model",
          "CheckpointLoaderSimple": "Loading the model", "CLIPLoader": "Loading the text encoder",
          "LTXAVTextEncoderLoader": "Loading the text encoder", "VAELoader": "Loading the VAE",
          "CLIPTextEncode": "Reading the prompt", "KSampler": "Generating", "KSamplerAdvanced": "Generating",
          "SamplerCustomAdvanced": "Generating", "VAEDecode": "Decoding", "VAEDecodeTiled": "Decoding",
          "SaveImage": "Saving", "SaveVideo": "Saving", "CreateVideo": "Encoding the video"}


# ------------------------------------------------------------ a minimal websocket client
class WebSocket:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self.reader, self.writer = reader, writer

    @classmethod
    async def connect(cls, host: str, port: int, path: str, timeout: float = 10.0) -> "WebSocket":
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        writer.write((f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        await writer.drain()
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout)
        lines = head.decode("latin-1").split("\r\n")
        if not lines[0].startswith("HTTP/1.1 101"):
            writer.close()
            raise ConnectionError(f"websocket refused: {lines[0]}")
        headers = {k.strip().lower(): v.strip() for k, _, v in (line.partition(":") for line in lines[1:] if line)}
        want = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
        if headers.get("sec-websocket-accept") != want:
            writer.close()
            raise ConnectionError("websocket handshake failed")
        return cls(reader, writer)

    async def _send(self, opcode: int, payload: bytes) -> None:
        mask = os.urandom(4)
        n = len(payload)
        head = bytes([0x80 | opcode])
        if n < 126:
            head += bytes([0x80 | n])
        elif n < 1 << 16:
            head += bytes([0x80 | 126]) + struct.pack("!H", n)
        else:
            head += bytes([0x80 | 127]) + struct.pack("!Q", n)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.writer.write(head + mask + masked)
        await self.writer.drain()

    async def recv(self) -> tuple[int, bytes] | None:
        """The next data message (opcode 1 text or 2 binary), or None when the server closed."""
        message, kind = bytearray(), 0
        while True:
            b1, b2 = await self.reader.readexactly(2)
            fin, opcode, n = b1 & 0x80, b1 & 0x0F, b2 & 0x7F
            if n == 126:
                n = struct.unpack("!H", await self.reader.readexactly(2))[0]
            elif n == 127:
                n = struct.unpack("!Q", await self.reader.readexactly(8))[0]
            mask = await self.reader.readexactly(4) if b2 & 0x80 else None
            payload = await self.reader.readexactly(n)
            if mask:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            if opcode == 8:  # close
                return None
            if opcode == 9:  # ping
                await self._send(10, payload)
                continue
            if opcode == 10:  # pong
                continue
            if opcode in (1, 2):
                kind = opcode
            message.extend(payload)
            if fin:
                return kind, bytes(message)

    async def close(self) -> None:
        try:
            await self._send(8, b"")
        except (ConnectionError, OSError):
            pass
        self.writer.close()


# ------------------------------------------------------------ HTTP
def _http(url: str, data: dict | None = None, timeout: float = 30.0) -> Any:
    body = json.dumps(data).encode() if data is not None else None
    request = urllib.request.Request(url, data=body, method="POST" if body is not None else "GET",
                                     headers={"Content-Type": "application/json"} if body is not None else {})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise ComfyRefused(exc.code, detail) from None
    return json.loads(raw) if raw.strip() else None


class ComfyRefused(Exception):
    def __init__(self, status: int, body: str):
        super().__init__(f"ComfyUI answered {status}")
        self.status, self.body = status, body


def describe_refusal(body: str) -> str:
    """ComfyUI's 400 for a graph it will not run, in one sentence."""
    try:
        data = json.loads(body)
    except ValueError:
        return body[:500]
    parts = []
    err = data.get("error") or {}
    if isinstance(err, dict) and err.get("message"):
        parts.append(str(err["message"]))
    for node_id, info in (data.get("node_errors") or {}).items():
        for e in (info or {}).get("errors") or []:
            parts.append(f"node {node_id} ({info.get('class_type')}): {e.get('message')}: {e.get('details')}")
    return "; ".join(parts)[:1500] or body[:500]


# ------------------------------------------------------------ the graph
def round_to(value: int, multiple: int) -> int:
    return max(multiple, int(round(value / multiple)) * multiple)


def build_prompt(template: dict, params: dict, values: dict) -> dict:
    """The template with each parameter's inputs set. Every node a parameter names must exist."""
    graph = copy.deepcopy(template)
    for name, targets in params.items():
        if name not in values:
            continue
        for node_id, input_name in targets:
            node = graph.get(node_id)
            if not isinstance(node, dict) or not isinstance(node.get("inputs"), dict):
                raise ModuleFailed(f"the workflow has no node {node_id} for {name}: install the module again",
                                   "ModuleUnavailable")
            node["inputs"][input_name] = values[name]
    return graph


def outputs_of(history: dict, prompt_id: str) -> list[dict]:
    entry = (history or {}).get(prompt_id) or {}
    files = []
    for node_out in (entry.get("outputs") or {}).values():
        for items in (node_out or {}).values():
            if isinstance(items, list):
                files.extend(i for i in items if isinstance(i, dict) and i.get("filename") and i.get("type") == "output")
    return files


def new_seed() -> int:
    return random.randrange(0, 2 ** 32)


async def generate(module: Any, model: Any, capability: str, values: dict, images: dict[str, str],
                   on_event: Callable[[dict], None] | None = None) -> list[Path]:
    """Run `model`'s graph for `capability` with `values` (parameter -> value); `images` maps an image
    parameter to a file to copy into ComfyUI's input folder. Returns the output files, in graph order."""
    with track(module.id):
        return await _generate(module, model, capability, values, images, on_event)


async def _generate(module: Any, model: Any, capability: str, values: dict, images: dict[str, str],
                    on_event: Callable[[dict], None] | None) -> list[Path]:
    workflow = model.workflows.get(capability)
    if workflow is None:
        raise ModuleFailed(f"{model.name} has no graph for {capability}", "ModuleUnavailable")
    try:
        template = json.loads((module.home / workflow.file).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ModuleFailed(f"the {module.manifest.name} module is damaged ({workflow.file}: {exc}): install it "
                           "again", "ModuleUnavailable") from None
    emit = on_event or (lambda event: None)
    emit({"event": "progress", "fraction": None, "message": "Starting ComfyUI"})
    server = await asyncio.to_thread(POOL.ensure, module)
    job = uuid.uuid4().hex[:12]
    work = module.home.parent / "work"
    copies: list[Path] = []
    with POOL.using(server):
        values = dict(values)
        values["prefix"] = f"ael/{job}"
        inbox = work / "input"
        inbox.mkdir(parents=True, exist_ok=True)
        for name, source in images.items():
            target = inbox / f"ael-{job}-{name}{Path(source).suffix.lower() or '.png'}"
            await asyncio.to_thread(shutil.copyfile, source, target)
            copies.append(target)
            values[name] = target.name
        graph = build_prompt(template, workflow.params, values)
        client = uuid.uuid4().hex
        ws = await WebSocket.connect("127.0.0.1", server.port, f"/ws?clientId={client}")
        prompt_id = None
        try:
            try:
                queued = await asyncio.to_thread(_http, server.url + "/api/prompt", {"prompt": graph, "client_id": client})
            except ComfyRefused as exc:
                raise ModuleFailed(f"ComfyUI refused the graph: {describe_refusal(exc.body)}") from None
            prompt_id = queued.get("prompt_id") if isinstance(queued, dict) else None
            if not prompt_id:
                raise ModuleFailed(f"ComfyUI did not queue the graph: {str(queued)[:300]}")
            await _follow(ws, prompt_id, graph, emit)
            history = await asyncio.to_thread(_http, f"{server.url}/api/history/{prompt_id}")
        except asyncio.CancelledError:
            if prompt_id:
                await asyncio.shield(asyncio.to_thread(_cancel, server.url, prompt_id))
            raise
        finally:
            await ws.close()
            for c in copies:
                try:
                    c.unlink()
                except OSError:
                    pass
    found = []
    for item in outputs_of(history, prompt_id):
        path = (work / "output" / (item.get("subfolder") or "") / item["filename"]).resolve()
        if path.is_file() and (work / "output").resolve() in path.parents:
            found.append(path)
    if not found:
        raise ModuleFailed("ComfyUI finished without writing a file")
    return found


def _cancel(url: str, prompt_id: str) -> None:
    for path, body in (("/api/queue", {"delete": [prompt_id]}), ("/api/interrupt", {"prompt_id": prompt_id})):
        try:
            _http(url + path, body, timeout=10)
        except (OSError, ComfyRefused, ValueError):
            pass


async def _follow(ws: WebSocket, prompt_id: str, graph: dict, emit: Callable[[dict], None]) -> None:
    stage = ""
    while True:
        try:
            message = await asyncio.wait_for(ws.recv(), RECV_IDLE_S)
        except asyncio.TimeoutError:
            raise ModuleFailed(f"ComfyUI said nothing for {RECV_IDLE_S // 60} minutes") from None
        except (asyncio.IncompleteReadError, ConnectionError, OSError):
            raise ModuleFailed("ComfyUI closed the connection (it may have run out of memory: see "
                               "modules/comfyui/logs/server.log in the data folder)") from None
        if message is None:
            raise ModuleFailed("ComfyUI closed the connection")
        kind, payload = message
        if kind != 1:
            continue  # previews
        try:
            event = json.loads(payload)
        except ValueError:
            continue
        etype, data = event.get("type"), event.get("data") or {}
        if data.get("prompt_id") not in (None, prompt_id):
            continue
        if etype == "executing":
            node = data.get("node")
            if node is None:
                return  # the older way to say the prompt is done
            label = STAGES.get((graph.get(str(node)) or {}).get("class_type", ""), "")
            if label and label != stage:
                stage = label
                emit({"event": "progress", "fraction": None, "message": label})
        elif etype == "progress":
            value, top = data.get("value"), data.get("max")
            if isinstance(value, (int, float)) and isinstance(top, (int, float)) and top > 0:
                label = stage or "Generating"
                emit({"event": "progress", "fraction": round(min(1.0, value / top), 3),
                      "message": f"{label}: step {int(value)} of {int(top)}"})
        elif etype == "execution_success":
            return
        elif etype == "execution_error":
            node_type = data.get("node_type") or "a node"
            text = str(data.get("exception_message") or "an error").strip()
            hint = " (out of GPU memory: try a smaller size or fewer seconds)" if "out of memory" in text.lower() else ""
            raise ModuleFailed(f"ComfyUI failed in {node_type}: {text[:800]}{hint}")
        elif etype == "execution_interrupted":
            raise ModuleFailed("ComfyUI was interrupted")
