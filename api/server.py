#!/usr/bin/env python3
"""Portal state API: stores one JSON document (the portal's layout and panels).

  GET  /api/state    200 + ETag, or 404 before the first save
  PUT  /api/state    application/json object, at most MAX_BYTES. Send If-Match: <etag>
                     (or If-None-Match: * for the first save); 412 if it changed meanwhile.
  GET  /api/health   liveness

Writes are atomic (temp file + rename); the previous version is kept as state.json.bak.
Standard library only. SIGHUP re-execs (picks up a new server.py), SIGTERM exits.
"""
import hashlib
import json
import os
import re
import signal
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

STATE_DIR = os.environ.get("STATE_DIR", "/data")
STATE = os.path.join(STATE_DIR, "state.json")
MAX_BYTES = 512 * 1024
PORT = int(os.environ.get("PORT", "8080"))
LOCK = threading.Lock()


def etag(body):
    return '"%s"' % hashlib.sha256(body).hexdigest()[:32]


def plain_etag(tag):
    """The ETag as this server made it. Compressing proxies change it on the way out
    (Caddy's `encode` turns "abc" into "abc-zstd", others add a W/ prefix), and
    browsers send that version back in If-Match."""
    tag = (tag or "").strip()
    if tag.startswith("W/"):
        tag = tag[2:]
    m = re.fullmatch(r'"([0-9a-f]{32})(?:-[a-z0-9]+)?"', tag)
    return '"%s"' % m.group(1) if m else tag


def read_state():
    try:
        with open(STATE, "rb") as f:
            return f.read()
    except FileNotFoundError:
        return None


def write_atomic(path, body):
    fd, tmp = tempfile.mkstemp(dir=STATE_DIR, prefix=".tmp-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise


class Handler(BaseHTTPRequestHandler):
    server_version = "portal-api"
    sys_version = ""

    def log_message(self, fmt, *args):
        if self.path != "/api/health":
            sys.stderr.write("%s\n" % (fmt % args))

    def reply(self, code, body=b"", headers=None):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def error(self, code, msg, headers=None):
        self.reply(code, json.dumps({"error": msg}).encode(), headers)

    def route(self):
        return urlsplit(self.path).path

    def do_GET(self):
        p = self.route()
        if p == "/api/health":
            return self.reply(200, b'{"ok":true}')
        if p != "/api/state":
            return self.error(404, "not found")
        body = read_state()
        if body is None:
            return self.error(404, "no saved state yet")
        self.reply(200, body, {"ETag": etag(body)})

    do_HEAD = do_GET

    def same_origin(self):
        # Browsers send Origin on PUT. Refuse other sites' pages (CSRF); a JSON body
        # already needs a CORS preflight, which this server never approves.
        origin = self.headers.get("Origin")
        if not origin:
            return True
        return urlsplit(origin).netloc == self.headers.get("Host", "")

    def do_PUT(self):
        if self.route() != "/api/state":
            return self.error(404, "not found")
        if not self.same_origin():
            return self.error(403, "cross-origin write refused")
        if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
            return self.error(415, "send application/json")
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.error(411, "Content-Length required")
        if length < 0 or length > MAX_BYTES:
            return self.error(413, "state is limited to %d bytes" % MAX_BYTES)
        try:
            doc = json.loads(self.rfile.read(length))
        except ValueError:
            return self.error(400, "body is not valid JSON")
        if not isinstance(doc, dict):
            return self.error(400, "state must be a JSON object")
        body = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode()

        with LOCK:
            current = read_state()
            if_match = self.headers.get("If-Match")
            if if_match and if_match != "*":
                if_match = plain_etag(if_match)
            if_none = self.headers.get("If-None-Match")
            if if_match and if_match != "*" and (current is None or etag(current) != if_match):
                return self.error(412, "state changed elsewhere", {"ETag": etag(current)} if current else None)
            if if_none == "*" and current is not None:
                return self.error(412, "state already exists", {"ETag": etag(current)})
            if current is not None:
                write_atomic(STATE + ".bak", current)
            write_atomic(STATE, body)
        self.reply(200, b'{"ok":true}', {"ETag": etag(body)})


def main():
    def reexec(*_):
        os.execv(sys.executable, [sys.executable, "-u"] + sys.argv)

    signal.signal(signal.SIGHUP, reexec)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    os.makedirs(STATE_DIR, exist_ok=True)
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    srv.daemon_threads = True
    sys.stderr.write("portal-api listening on :%d, state in %s\n" % (PORT, STATE))
    srv.serve_forever()


if __name__ == "__main__":
    main()
