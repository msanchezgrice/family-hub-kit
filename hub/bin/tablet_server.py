#!/usr/bin/env python3
"""Wall-tablet dashboard server (home network only, read-only).

Serves web/tablet.html + tiles.js and proxies a few read-only Home Assistant calls so the HA token never
reaches the browser. Camera images (indoor included) are fetched on demand and are never stored or sent
anywhere else. Requires the tablet key once: open http://<this computer>:<port>/?k=<tablet_key>; after that a
cookie keeps the tablet signed in. Stdlib only. Port: hub.tablet_port (default 8081).
"""
import hmac, json, os, sys, threading, time, urllib.parse
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402

WEB = os.path.join(C.ROOT, "web")
KEY = C.secret("tablet_key")
_cache = {"t": 0, "v": None}
_lock = threading.Lock()
STATIC = {"/": "tablet.html", "/index.html": "tablet.html", "/tiles.js": "tiles.js"}


def data():
    s = C.summary(with_history=True)
    s["events"] = C.calendar_events(days=5)
    s["productName"] = C.config().get("product_name", "Family Hub")
    s["locale"] = C.config().get("locale")
    for c in s.get("cameras", []):
        c.pop("entity", None)
    return s


class H(SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_bytes(self, code, ctype, body):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, obj, code=200):
        self.send_bytes(code, "application/json", json.dumps(obj).encode())

    def authed(self, u):
        k = urllib.parse.parse_qs(u.query).get("k", [""])[0]
        c = self.headers.get("Cookie", "")
        ck = next((p.split("=", 1)[1] for p in c.split("; ") if p.startswith("hk=")), "")
        return hmac.compare_digest(k, KEY) or hmac.compare_digest(ck, KEY), bool(k)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        ok, via_query = self.authed(u)
        if not ok:
            return self.send_bytes(403, "text/plain", b"Not authorised. Open the link with its access key.")
        if via_query and u.path == "/":
            self.send_response(302)
            self.send_header("Set-Cookie", f"hk={KEY}; HttpOnly; SameSite=Strict; Max-Age=31536000; Path=/")
            self.send_header("Location", "/")
            self.end_headers()
            return
        try:
            if u.path in STATIC:
                f = STATIC[u.path]
                ctype = "text/javascript; charset=utf-8" if f.endswith(".js") else "text/html; charset=utf-8"
                return self.send_bytes(200, ctype, open(os.path.join(WEB, f), "rb").read())
            if u.path == "/api/summary":
                with _lock:
                    if time.time() - _cache["t"] > 20 or _cache["v"] is None:
                        _cache["v"], _cache["t"] = data(), time.time()
                return self.send_json(_cache["v"])
            if u.path.startswith("/api/cam/"):
                slug = u.path.rsplit("/", 1)[1]
                cam = next((c for c in C.config().get("cameras") or [] if c["slug"] == slug), None)
                if not cam:
                    return self.send_json({"error": "unknown camera"}, 404)
                body, ct = C.ha(f"/api/camera_proxy/{cam['entity']}", raw=True)
                return self.send_bytes(200, ct or "image/jpeg", body)
            if u.path.startswith("/api/pet/"):
                name = urllib.parse.unquote(u.path.rsplit("/", 1)[1])
                pet = next((p for p in C.config().get("pets") or [] if C.slugify(p["name"]) == name), None)
                path = C.pet_photo_path(pet["name"]) if pet else None
                if not path or not os.path.exists(path):
                    return self.send_json({"error": "no photo"}, 404)
                return self.send_bytes(200, "image/jpeg", open(path, "rb").read())
        except Exception as ex:
            return self.send_json({"error": str(ex)[:200]}, 502)
        return self.send_bytes(404, "text/plain", b"not found")


if __name__ == "__main__":
    port = int(os.environ.get("PORT") or C.section("hub").get("tablet_port", 8081))
    print(f"tablet dashboard on :{port} (access key required)")
    ThreadingHTTPServer(("0.0.0.0", port), H).serve_forever()
