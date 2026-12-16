#!/usr/bin/env python3
"""Calendar-only wall page for a paper-like tablet or any browser on the home network.

Serves web/wall.html and /api/cal (today + next 6 days from Home Assistant's calendar entities).
Calendar only: no cameras or device data, so it needs no key. Stdlib only. Port: hub.wall_port (default 8080).
Optional: put a self-signed wall-cert.pem / wall-key.pem in ~/familyhub/state/ and the same port also answers
HTTPS (for browsers that force https on local addresses). Never commit those files.
"""
import json, os, sys, threading, time, urllib.parse
from datetime import datetime
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402

WEB = os.path.join(C.ROOT, "web")
_cache = {"t": 0, "v": None}
_lock = threading.Lock()


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, ctype, body):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path in ("/", "/wall", "/index.html"):
            return self.send(200, "text/html; charset=utf-8", open(os.path.join(WEB, "wall.html"), "rb").read())
        if path == "/api/cal":
            try:
                with _lock:
                    if time.time() - _cache["t"] > 120 or _cache["v"] is None:
                        _cache["v"] = {"generated": datetime.now(C.tz()).isoformat(), "events": C.calendar_events(7)}
                        _cache["t"] = time.time()
                return self.send(200, "application/json", json.dumps(_cache["v"]).encode())
            except Exception as ex:
                return self.send(502, "application/json", json.dumps({"error": str(ex)[:200]}).encode())
        self.send(404, "text/plain", b"not found")


class DualServer(ThreadingHTTPServer):
    """Answers plain HTTP and HTTPS on the same port."""

    def __init__(self, addr, handler, ctx):
        super().__init__(addr, handler)
        self.ctx = ctx

    def get_request(self):
        import socket
        sock, addr = self.socket.accept()
        sock.settimeout(10)
        try:
            first = sock.recv(1, socket.MSG_PEEK)
        except OSError:
            first = b""
        if first == b"\x16" and self.ctx:  # TLS ClientHello
            sock = self.ctx.wrap_socket(sock, server_side=True, do_handshake_on_connect=False)
        sock.settimeout(None)
        return sock, addr


if __name__ == "__main__":
    import ssl
    port = int(os.environ.get("PORT") or C.section("hub").get("wall_port", 8080))
    cert, key = (os.path.join(C.STATE, f) for f in ("wall-cert.pem", "wall-key.pem"))
    ctx = None
    if os.path.exists(cert) and os.path.exists(key):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
    print(f"wall page on :{port}")
    DualServer(("0.0.0.0", port), H, ctx).serve_forever()
