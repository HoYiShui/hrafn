"""Synthetic loopback reads for isolated native Preview diagnostics."""

import json
import secrets
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs
from uuid import uuid4


class _FixtureServer(ThreadingHTTPServer):
    daemon_threads = False

    def handle_error(self, request, client_address):
        pass  # Never log request data, even on a disconnected client.


@contextmanager
def fixture():
    """Yield child-process API environment overrides while the fixture is listening."""
    token = secrets.token_urlsafe(32)
    authorization = f"Bearer {token}".encode("ascii")
    now_ms = time.time_ns() // 1_000_000
    idle_ref, pending_ref, personal_ref, epoch, request_id, event_ref = (
        str(uuid4()) for _ in range(6)
    )
    idle = {"session_ref": idle_ref, "name": "隔离复盘"}
    pending = {"session_ref": pending_ref, "name": "隔离生成"}
    personal = {"session_ref": personal_ref, "name": "个人助手"}
    idle_activity = {
        "latest_activity_ms": now_ms,
        "running": False,
        "awaiting_confirmation": False,
    }
    navigation = {
        "sessions": [
            {**idle, "activity": {**idle_activity, "dialogue_only": True}},
            {**pending, "activity": {
                **idle_activity, "latest_activity_ms": now_ms - 60_000,
                "dialogue_only": True, "running": True, "latest_message_seq": 1,
            }},
        ],
        "personal": {**personal, "activity": idle_activity},
        "personal_archives": [],
    }
    message = {
        "session_ref": pending_ref,
        "seq": 1,
        "event_ref": event_ref,
        "request_id": request_id,
        "received_at_ms": now_ms - 60_000,
        "text": "请整理这段合成测试记录。",
        "result": {"state": "pending"},
    }
    empty_page = {"messages": [], "next_before": None}
    pages = {
        "/v1/sessions": navigation,
        f"/v1/sessions/{idle_ref}/messages": {**idle, **empty_page},
        f"/v1/sessions/{pending_ref}/messages": {
            **pending, **empty_page, "messages": [message],
        },
        "/v1/personal/messages": {**personal, **empty_page, "binding_epoch": epoch},
    }
    result_path = f"/v1/results/{request_id}"
    result = {"kind": "result", "event_ref": event_ref, "state": "pending"}

    class Handler(BaseHTTPRequestHandler):
        timeout = 1

        def log_message(self, format, *args):
            pass

        def parse_request(self):
            if not super().parse_request():
                return False
            if self.command != "GET":
                self.send_json(405, {}, allow_get=True)
                return False
            return True

        def do_GET(self):
            supplied = self.headers.get_all("Authorization", [])
            if len(supplied) != 1 or not secrets.compare_digest(
                supplied[0].encode("latin-1"), authorization
            ):
                return self.send_json(401, {})

            path, _, query = self.path.partition("?")
            params = parse_qs(query, keep_blank_values=True)
            if path == result_path and params.get("scope") == [f"session:{pending_ref}"]:
                if params.get("progress") == ["1"]:
                    return self.send_json(200, {**result, "progress": {
                        "stage": "processing", "tools": [], "can_stop": True,
                    }})
                return self.send_json(200, result)
            if path == "/v1/personal/messages" and params.get(
                "conversation", [personal_ref]
            ) != [personal_ref]:
                return self.send_json(404, {})
            page = pages.get(path)
            if page is None:
                return self.send_json(404, {})
            if path.endswith("/messages") and "before" in params:
                # All pages have no continuation. The only synthetic message has seq 1.
                before, *duplicates = params["before"]
                if duplicates or not before.isascii() or not before.isdecimal() or len(before) > 16:
                    return self.send_json(400, {})
                if int(before) <= 1:
                    page = {**page, **empty_page}
            self.send_json(200, page)

        def send_json(self, status, data, *, allow_get=False):
            body = json.dumps({"schema_version": 1, **data}, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            if allow_get:
                self.send_header("Allow", "GET")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

    with _FixtureServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
        worker.start()
        try:
            yield {"API_PORT": str(server.server_port), "API_AUTH_TOKEN": token}
        finally:
            server.shutdown()
            worker.join()
