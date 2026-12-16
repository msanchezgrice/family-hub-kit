#!/usr/bin/env python3
"""Bridge between Home Assistant (on the home network) and the Family Hub web app.

  home_bridge.py push   build the home summary + small outdoor camera stills + pet photos, POST /api/home/push
  home_bridge.py poll   fetch queued commands from /api/home/commands, run the allow-listed ones via HA,
                        report each result, then push a fresh summary so the app shows the new state.

Privacy: INDOOR camera images are never sent. Outdoor stills are sent only for cameras with
"indoor": false and "push_snapshot" not false. The command allow-list is re-checked here (common.check_action),
so a compromised web app cannot widen what runs at home.
Stdlib only. Secrets: ~/.config/familyhub/{ha_token,home_push_secret}.
"""
import base64, json, os, subprocess, sys, tempfile, time, urllib.parse
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402

MAX_AGE = 10 * 60  # never run a command older than this


def log(msg):
    C.log("bridge", msg)


def resize(body, max_px):
    """Shrink a JPEG with macOS `sips` (or return as-is elsewhere)."""
    if not os.path.exists("/usr/bin/sips"):
        return body
    with tempfile.TemporaryDirectory() as d:
        src, dst = os.path.join(d, "in"), os.path.join(d, "out.jpg")
        open(src, "wb").write(body)
        subprocess.run(["/usr/bin/sips", "-Z", str(max_px), "-s", "format", "jpeg", "-s", "formatOptions", "70",
                        src, "--out", dst], check=True, capture_output=True, timeout=30)
        return open(dst, "rb").read()


def event_image(cam):
    """Some cloud cameras time out on live snapshots; use the newest motion-event thumbnail instead."""
    fb = cam.get("event_image_fallback")
    if not fb:
        return None
    ev = C.ha(f"/api/states/{fb['event_entity']}")
    token = (ev.get("attributes") or {}).get("nest_event_id")
    if not token:
        return None
    body, _ = C.ha(f"/api/nest/event_media/{fb['device_id']}/{urllib.parse.quote(token)}/thumbnail", raw=True)
    return body


def snapshot(cam, max_px):
    try:
        body, _ = C.ha(f"/api/camera_proxy/{cam['entity']}", raw=True)
    except Exception:
        body = event_image(cam)
        if body is None:
            raise
    if not body or len(body) < 200:
        return None
    return resize(body, max_px)


def pushable(cam):
    return cam.get("indoor") is False and cam.get("push_snapshot") is not False


def push():
    lock = C.single_instance("push")
    if not lock:
        return log("push: another push running, skipped")
    cfg = C.config()
    max_px = C.section("hub").get("snapshot_max_px", 480)
    s = C.summary(with_history=True)
    images = {}
    for cam in cfg.get("cameras") or []:
        if not pushable(cam):
            continue  # indoor frames never leave the house
        try:
            jpg = snapshot(cam, max_px)
            if jpg:
                images[cam["slug"]] = base64.b64encode(jpg).decode()
        except Exception as ex:
            log(f"push: snapshot {cam['slug']} failed: {str(ex)[:120]}")
    # pet photos: the latest sighting crop. Skip if it came from an indoor camera (has_photo stays local).
    for p in s.get("pets") or []:
        path = C.pet_photo_path(p["name"])
        last = (p.get("sightings") or [{}])[-1] if p.get("sightings") else {}
        if p.get("has_photo") and last.get("indoor") is False:
            try:
                images["pet_" + C.slugify(p["name"])] = base64.b64encode(resize(open(path, "rb").read(), max_px)).decode()
            except Exception as ex:
                log(f"push: pet photo failed {ex}")
        else:
            p["has_photo"] = False
    for c in s.get("cameras") or []:
        c.pop("entity", None)
    r = C.site("/api/home/push", "POST", {"summary": s, "images": images})
    log(f"push: ok images={r.get('images')} refused={r.get('refused')} cams={len(s.get('cameras', []))}")


def describe(ents):
    out = []
    for e in ents:
        st = C.ha(f"/api/states/{e}")
        a = st.get("attributes", {})
        name = a.get("friendly_name", e)
        if e.startswith("climate."):
            out.append(f"{name}: set to {a.get('temperature')}°, {st['state']}")
        else:
            out.append(f"{name}: {st['state']}")
    return "; ".join(out)


def poll():
    lock = C.single_instance("poll")
    if not lock:
        return
    cmds = C.site("/api/home/commands").get("commands", [])
    if not cmds:
        return
    for c in cmds:
        cid = c.get("id")
        try:
            created = datetime.fromisoformat(c["created"].replace("Z", "+00:00"))
            if (datetime.now(timezone.utc) - created).total_seconds() > MAX_AGE:
                raise ValueError("too old, not run")
            ents, want = C.run_action(c.get("action"), c.get("params") or {})
            msg = "done"
            for _ in range(5):  # give the device a moment to report its new state
                if not ents:
                    break
                time.sleep(2)
                msg = describe(ents)
                if want is None or all(x.endswith(": " + want) for x in msg.split("; ")):
                    break
            ok, message = True, msg
        except Exception as ex:
            ok, message = False, str(ex)[:250]
        log(f"cmd {cid} {c.get('action')} {json.dumps(c.get('params'))} -> {'ok' if ok else 'FAIL'} {message}")
        try:
            C.site("/api/home/commands/result", "POST", {"id": cid, "ok": ok, "message": message})
        except Exception as ex:
            log(f"cmd {cid}: result report failed {ex}")
    try:
        push()
    except Exception as ex:
        log(f"push after commands failed: {ex}")


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "push"
    try:
        push() if mode == "push" else poll()
    except Exception as ex:
        log(f"{mode}: error {str(ex)[:300]}")
        sys.exit(1)
