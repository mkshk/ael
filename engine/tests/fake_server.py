"""A fake model server for tests: answers like Ollama (/api/*), an OpenAI-compatible server or Anthropic (/v1/*)."""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class FakeServer:
    """`routes[path]` -> fn(body) -> (code, json) or (code, json, headers). Routes and `requests` use the path
    without its query; `headers` and `queries` keep what each request sent."""

    def __init__(self):
        self.requests: list[tuple[str, dict]] = []
        self.headers: list[dict] = []
        self.queries: list[str] = []
        self.routes: dict = {}
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def _reply(self, body):
                path, _, query = self.path.partition("?")
                fake.requests.append((path, body))
                fake.headers.append({k.lower(): v for k, v in self.headers.items()})
                fake.queries.append(query)
                route = fake.routes.get(path)
                code, data, *extra = route(body) if route else (404, {"error": "no route"})
                raw = json.dumps(data).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                for name, value in (extra[0] if extra else {}).items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0))
                self._reply(json.loads(self.rfile.read(length) or b"{}"))

            def do_GET(self):
                self._reply({})

            def log_message(self, *a):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()

    def bodies(self, path):
        return [b for p, b in self.requests if p == path]

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def ollama_chat(content, **extra):
    def route(body):
        text = content(body) if callable(content) else content
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": text},
                     "done_reason": "stop", "prompt_eval_count": 12, "eval_count": 5, **extra}
    return route


def anthropic_message(content, stop_reason="end_turn", **extra):
    def route(body):
        text = content(body) if callable(content) else content
        return 200, {"id": "msg_1", "type": "message", "role": "assistant", "model": body["model"],
                     "content": [{"type": "text", "text": text}], "stop_reason": stop_reason, "stop_sequence": None,
                     "usage": {"input_tokens": 10, "output_tokens": 5, "cache_creation_input_tokens": 100,
                               "cache_read_input_tokens": 1000}, **extra}
    return route


def anthropic_error(status, message, kind="invalid_request_error"):
    def route(body):
        return status, {"type": "error", "error": {"type": kind, "message": message}}, {"x-should-retry": "false"}
    return route
