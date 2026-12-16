#!/usr/bin/env python3
"""Pet tracker: on-device animal detection on your own cameras, no cloud, no API costs.

Runs every pet_tracker.interval_sec from launchd, but only does work inside pet_tracker.active_hours:
  * hourly: checks every camera listed for a pet;
  * otherwise: only cameras whose activity_entity (time of the last motion event) changed since the last run.
Pictures: the camera's still snapshot from Home Assistant, or, when ffmpeg is installed and the camera exposes a
recent clip URL (attribute video_url), up to 4 frames from that clip.
Detection: detector "yolo" = YOLO11 via ONNX Runtime (yolodetect.py in ~/familyhub/petenv);
           detector "apple_vision" = the animaldetect Swift helper (macOS Vision framework).
Writes ~/familyhub/state/pet_<name>.json (+ .jpg of the latest sighting). Nothing leaves the house;
home_bridge.py sends the photo to the app only when the sighting came from an OUTDOOR camera.
One pet per species is supported (the detectors see "a cat", not which cat).
"""
import hashlib, json, os, shutil, subprocess, sys, tempfile, time
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402

HOURLY = 3600


def detector_cmd():
    det = C.section("pet_tracker").get("detector", "yolo")
    if det == "apple_vision":
        return [os.path.join(C.ROOT, "bin", "animaldetect")]
    return [os.path.join(C.ROOT, "petenv", "bin", "python"), os.path.join(C.ROOT, "bin", "yolodetect.py")]


def load(name):
    try:
        return json.load(open(C.pet_state_path(name)))
    except Exception:
        return {"sightings": [], "last_full": 0, "activity": {}}


def save(name, st):
    C.atomic_write(C.pet_state_path(name), json.dumps(st, indent=1))


def overlap(a, b):
    if not a or not b:
        return 0
    ix = max(0, min(a[2], b[2]) - max(a[0], b[0])); iy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union else 0


def status_text(st, now):
    s = st["sightings"][-1] if st["sightings"] else None
    if not s:
        return "Not spotted yet today"
    t = datetime.fromisoformat(s["time"])
    hhmm = t.strftime("%I:%M %p").lstrip("0")
    where = s["camera"].lower()
    if st.get("seen_now"):
        return f"{'Inside' if s['indoor'] else 'Outside'} · {'resting in the ' if s.get('resting') else ''}{where}"
    if s["indoor"]:
        return f"Inside, out of view · last seen {where} {hhmm}"
    if (now - t).total_seconds() < 2 * 3600:
        return f"Probably outside · last seen {where} {hhmm}"
    return f"Not seen since {hhmm} ({where})"


def clip_frames(url, out_prefix, n=4):
    """Optional: pull n frames from a motion clip with ffmpeg. Returns [] if ffmpeg is missing or fails."""
    ff = shutil.which("ffmpeg")
    if not ff:
        return []
    pattern = out_prefix + "_%02d.jpg"
    try:
        subprocess.run([ff, "-loglevel", "error", "-y", "-i", url, "-vf", "fps=1/2,scale=960:-2", "-frames:v", str(n), pattern],
                       capture_output=True, timeout=90, check=True)
    except Exception:
        return []
    return [pattern % i for i in range(1, n + 1) if os.path.exists(pattern % i)]


def track(pet, cams_by_entity, states, now, force_full):
    name, species = pet["name"], pet["species"]
    key = "cats" if species == "cat" else "dogs"
    min_conf = C.section("pet_tracker").get("min_confidence", 0.45)
    st = load(name)
    st.setdefault("activity", {})
    full = force_full or time.time() - st.get("last_full", 0) >= HOURLY
    targets = []
    for ent in pet["cameras"]:
        cam = cams_by_entity.get(ent)
        if not cam or ent not in states:
            continue
        act_ent = cam.get("activity_entity")
        act = (states.get(act_ent) or {}).get("state") if act_ent else None
        moved = bool(act) and act != st["activity"].get(ent)
        if act:
            st["activity"][ent] = act
        if full or moved:
            targets.append((cam, moved, (states[ent] or {}).get("attributes", {})))
    if not targets:
        save(name, st)
        return
    with tempfile.TemporaryDirectory() as tmp:
        shots = []
        for cam, moved, attrs in targets:
            label, indoor, ent = cam["name"], cam["indoor"], cam["entity"]
            url, vid = attrs.get("video_url"), attrs.get("last_video_id")
            if moved and url and vid and st.setdefault("last_video", {}).get(ent) != vid:
                frames = clip_frames(url, os.path.join(tmp, cam["slug"]))
                if frames:
                    st["last_video"][ent] = vid
                    shots += [(label, indoor, f) for f in frames]
                    continue
            try:
                jpg, _ = C.ha(f"/api/camera_proxy/{ent}", raw=True, timeout=30)
            except Exception as ex:
                C.log("pets", f"snapshot failed {cam['slug']}: {ex}")
                continue
            if len(jpg) < 5000:
                continue
            h = hashlib.sha1(jpg).hexdigest()
            if st.setdefault("img_hash", {}).get(ent) == h:
                continue  # the camera hasn't refreshed its picture; don't re-count it
            st["img_hash"][ent] = h
            p = os.path.join(tmp, cam["slug"] + ".jpg")
            open(p, "wb").write(jpg)
            shots.append((label, indoor, p))
        if not shots:
            st["checked"] = now.isoformat()
            save(name, st)
            return
        out = subprocess.run(detector_cmd() + [s[2] for s in shots], capture_output=True, text=True, timeout=240).stdout
        res = json.loads(out or "[]")
        best = None
        for r, shot in zip(res, shots):
            for c in r.get(key, []) if isinstance(r.get(key), list) else []:
                if c["conf"] >= min_conf and (best is None or c["conf"] > best[0]["conf"]):
                    best = (c, shot)
        st["seen_now"] = bool(best)
        if best:
            c, (label, indoor, p) = best
            prev = st["sightings"][-1] if st["sightings"] else None
            resting = bool(prev and prev["camera"] == label and overlap(prev.get("box"), c["box"]) > 0.5)
            st["sightings"].append({"time": now.isoformat(), "camera": label, "indoor": indoor,
                                    "confidence": round(c["conf"], 2), "box": [round(x, 3) for x in c["box"]], "resting": resting})
            C.atomic_write(C.pet_photo_path(name), open(p, "rb").read())
    today = now.date().isoformat()
    keep = [s for s in st["sightings"] if s["time"][:10] == today]
    st["sightings"] = (keep or st["sightings"][-1:])[-40:]
    if full:
        st["last_full"] = time.time()
    st["checked"] = now.isoformat()
    st["status"] = status_text(st, now)
    save(name, st)
    C.log("pets", f"{name}: checked {len(shots)} pictures; seen={st['seen_now']} | {st['status']}")


def main():
    if not C.feature("pet_tracker"):
        return print("pet_tracker feature is off")
    cfg = C.config()
    now = datetime.now(C.tz())
    lo, hi = C.section("pet_tracker").get("active_hours", [6, 22])
    if not (lo <= now.hour < hi) and "--force" not in sys.argv:
        for p in cfg.get("pets") or []:
            st = load(p["name"]); st["status_note"] = f"Paused overnight (checks {lo}:00–{hi}:00)"; save(p["name"], st)
        return
    states = C.states()
    cams = {c["entity"]: c for c in cfg.get("cameras") or []}
    for p in cfg.get("pets") or []:
        st = load(p["name"]); st.pop("status_note", None); save(p["name"], st)
        try:
            track(p, cams, states, now, "--full" in sys.argv)
        except Exception as ex:
            C.log("pets", f"{p['name']}: failed {str(ex)[:200]}")


if __name__ == "__main__":
    main()
