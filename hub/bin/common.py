#!/usr/bin/env python3
"""Shared helpers for the Family Hub scripts that run on the home computer.

Stdlib only (works with macOS /usr/bin/python3, 3.9+).
  * settings:  ~/familyhub/config/household.json (same file the web app uses; FAMILYHUB_CONFIG overrides)
  * secrets:   one value per file in ~/.config/familyhub/ (mode 0600; FAMILYHUB_SECRETS overrides)
               ha_token, home_push_secret, tablet_key, trmnl_webhook
  * state:     ~/familyhub/state/ (pet sightings, house log database, logs)
Nothing here prints a secret.
"""
import fcntl, json, os, re, stat, sys, urllib.error, urllib.parse, urllib.request
from datetime import datetime, timedelta, timezone

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    sys.exit("Python 3.9 or newer is required")

BIN = os.path.dirname(os.path.abspath(__file__))
ROOT = os.environ.get("FAMILYHUB_HOME") or os.path.dirname(BIN)
CONFIG = os.environ.get("FAMILYHUB_CONFIG") or os.path.join(ROOT, "config", "household.json")
SECRETS = os.environ.get("FAMILYHUB_SECRETS") or os.path.expanduser("~/.config/familyhub")
STATE = os.path.join(ROOT, "state")
LOGS = os.path.join(STATE, "logs")
REFUSED_DOMAINS = ("lock", "alarm_control_panel", "cover", "camera", "siren", "valve")

_cfg = None


def config():
    global _cfg
    if _cfg is None:
        with open(CONFIG) as f:
            _cfg = json.load(f)
        if not _cfg.get("timezone"):
            sys.exit("household.json: timezone is required")
    return _cfg


def tz():
    return ZoneInfo(config()["timezone"])


def feature(name):
    return bool((config().get("features") or {}).get(name))


def section(name, default=None):
    v = config().get(name)
    return v if isinstance(v, dict) else (default or {})


def secret(name, required=True):
    """Read one secret file. Refuses files other users can read."""
    path = os.path.join(SECRETS, name)
    try:
        st = os.stat(path)
    except FileNotFoundError:
        if required:
            sys.exit(f"missing secret file {path} (run hub/install.sh to create it)")
        return None
    if st.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        sys.exit(f"{path} must be readable only by you: chmod 600 {path}")
    with open(path) as f:
        return f.read().strip()


def log(name, msg):
    os.makedirs(LOGS, exist_ok=True)
    path = os.path.join(LOGS, name + ".log")
    with open(path, "a") as f:
        f.write(f"{datetime.now().isoformat(timespec='seconds')} {msg}\n")
    trim(path)


def trim(path, keep=2000):
    try:
        if os.path.getsize(path) < 400_000:
            return
        lines = open(path).readlines()
        if len(lines) > keep:
            open(path, "w").writelines(lines[-keep:])
    except OSError:
        pass


def single_instance(name):
    """Returns a held lock file, or None if another copy is already running."""
    os.makedirs(STATE, exist_ok=True)
    lock = open(os.path.join(STATE, f".{name}.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return None
    return lock


def atomic_write(path, data):
    tmp = path + ".tmp"
    mode = "wb" if isinstance(data, (bytes, bytearray)) else "w"
    with open(tmp, mode) as f:
        f.write(data)
    os.replace(tmp, path)


def num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def slugify(name):
    return re.sub(r"[^a-z0-9]+", "_", str(name).lower()).strip("_")


# ---------------------------------------------------------------- Home Assistant
_token = None


def _ha_urls():
    h = section("home_assistant")
    base = h.get("base_url")
    if not base:
        sys.exit("household.json: home_assistant.base_url is required")
    return base.rstrip("/"), (h.get("fallback_url") or "").rstrip("/") or None


def ha(path, method="GET", body=None, raw=False, timeout=20):
    """Call the Home Assistant REST API. If the LAN address can't be reached at all, retry once on fallback_url."""
    global _token
    if _token is None:
        _token = secret("ha_token")
    base, fallback = _ha_urls()
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Authorization": f"Bearer {_token}", "Content-Type": "application/json"}

    def go(url):
        req = urllib.request.Request(url + path, method=method, data=data, headers=headers)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return (r.read(), r.headers.get("Content-Type")) if raw else json.load(r)
    try:
        return go(base)
    except urllib.error.HTTPError:
        raise  # HA answered; a real error, don't retry
    except (urllib.error.URLError, OSError):
        if not fallback:
            raise
        return go(fallback)


def states():
    return {s["entity_id"]: s for s in ha("/api/states")}


def history(entity, hours=24, points=48):
    since = (datetime.now(tz()) - timedelta(hours=hours)).isoformat()
    h = ha(f"/api/history/period/{urllib.parse.quote(since)}?filter_entity_id={urllib.parse.quote(entity)}&minimal_response&no_attributes")
    pts = [[x.get("last_changed") or x.get("lu"), num(x.get("state"))] for x in (h[0] if h else [])]
    pts = [p for p in pts if p[1] is not None and p[0]]
    step = max(1, len(pts) // points)
    return pts[::step][-points:]


# ---------------------------------------------------------------- the web app
def site(path, method="GET", body=None, timeout=60):
    url = config()["public_url"].rstrip("/")
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url + path, method=method, data=data,
                                 headers={"Authorization": f"Bearer {secret('home_push_secret')}",
                                          "Content-Type": "application/json", "User-Agent": "familyhub-bridge"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


# ---------------------------------------------------------------- calendars (via HA's Google Calendar entities)
def calendar_events(days=7):
    zone = tz()
    now = datetime.now(zone)
    start = datetime.combine(now.date(), datetime.min.time(), zone)
    q = urllib.parse.urlencode({"start": start.isoformat(), "end": (start + timedelta(days=days)).isoformat()})
    out, seen = [], set()
    for c in section("home_assistant").get("calendar_entities") or []:
        try:
            items = ha(f"/api/calendars/{c['entity']}?{q}")
        except Exception:
            continue
        for e in items:
            s, en = e["start"], e["end"]
            allday = "date" in s
            st = s["date"] if allday else datetime.fromisoformat(s["dateTime"]).astimezone(zone).isoformat()
            et = en["date"] if allday else datetime.fromisoformat(en["dateTime"]).astimezone(zone).isoformat()
            key = ((e.get("summary") or "").lower(), st)
            if key in seen:
                continue
            seen.add(key)
            out.append({"title": e.get("summary") or "(no title)", "loc": e.get("location") or "",
                        "kind": c.get("kind", "family"), "allday": allday, "start": st, "end": et})
    return out


# ---------------------------------------------------------------- the home summary (shared by tablet + bridge)
ON = ("on", "playing", "open", "heat", "cool", "home")


def control_entities(cfg=None):
    cfg = cfg or config()
    ents = []
    for a in cfg.get("actions") or []:
        ents += a.get("entities") or []
        ents += a.get("zones") or []
        if a.get("entity"):
            ents.append(a["entity"])
    for t in (cfg.get("dashboard") or {}).get("tiles") or []:
        ents += [i["entity"] for i in t.get("items") or []]
        if t.get("fan_entity"):
            ents.append(t["fan_entity"])
    return sorted(set(ents))


def _tile(t, st, at):
    typ = t["type"]
    out = {"id": t["id"], "type": typ, "title": t["title"]}
    if typ == "air":
        out["values"] = {k: num(st(e)) for k, e in (t.get("sensors") or {}).items() if k != "outdoor_aqi"}
        if (t.get("sensors") or {}).get("outdoor_aqi"):
            out["outdoor_aqi"] = num(st(t["sensors"]["outdoor_aqi"]))
        out["category"] = st(t["category_entity"]) if t.get("category_entity") else None
        out["fan"] = st(t["fan_entity"]) if t.get("fan_entity") else None
        out["filter_life"] = num(st(t["filter_life_entity"])) if t.get("filter_life_entity") else None
    elif typ == "climate":
        a = at(t["entity"])
        out.update({"mode": st(t["entity"]), "action": a.get("hvac_action"), "current": a.get("current_temperature"),
                    "target": a.get("temperature"), "low": a.get("target_temp_low"), "high": a.get("target_temp_high"),
                    "humidity": num(st(t["humidity_entity"])) if t.get("humidity_entity") else a.get("current_humidity")})
    elif typ == "devices":
        items = []
        for i in t.get("items") or []:
            s = st(i["entity"])
            a = at(i["entity"])
            detail = a.get("media_title") if s == "playing" else None
            items.append({"label": i["label"], "entity": i["entity"], "state": s, "detail": detail})
        out["items"] = items
    elif typ == "sensors":
        out["items"] = [{"label": i["label"], "value": num(st(i["entity"])) if num(st(i["entity"])) is not None else st(i["entity"]),
                         "unit": i.get("unit") or at(i["entity"]).get("unit_of_measurement")} for i in t.get("items") or []]
    elif typ == "irrigation":
        out["zones"] = [{"n": n + 1, "on": st(e) == "on"} for n, e in enumerate(t.get("zones") or [])]
        out["rain_sensor"] = (st(t["rain_sensor_entity"]) == "on") if t.get("rain_sensor_entity") else None
        out["rain_delay"] = num(st(t["rain_delay_entity"])) if t.get("rain_delay_entity") else None
    elif typ == "network":
        out["up"] = (st(t["wan_entity"]) == "on") if t.get("wan_entity") else None
        out["down_mbps"] = num(st(t["down_entity"])) if t.get("down_entity") else None
        out["up_mbps"] = num(st(t["up_entity"])) if t.get("up_entity") else None
    return out


def summary(with_history=False):
    cfg = config()
    S = states()
    st = lambda e: (S.get(e) or {}).get("state")
    at = lambda e: (S.get(e) or {}).get("attributes") or {}
    out = {"now": datetime.now(tz()).isoformat(), "tiles": {}, "alerts": []}

    w = section("home_assistant").get("weather_entity")
    if w and w in S:
        wa = at(w)
        out["weather"] = {"cond": st(w), "temp": wa.get("temperature"), "unit": wa.get("temperature_unit"),
                          "humidity": wa.get("humidity"), "wind": wa.get("wind_speed"), "daily": []}
        try:
            r = ha("/api/services/weather/get_forecasts?return_response", "POST", {"entity_id": w, "type": "daily"})
            fc = r["service_response"][w]["forecast"][:5]
            out["weather"]["daily"] = [{"d": f["datetime"], "hi": f.get("temperature"), "lo": f.get("templow"),
                                        "cond": f.get("condition"), "rain": f.get("precipitation_probability")} for f in fc]
        except Exception:
            pass  # forecast is optional

    for t in (cfg.get("dashboard") or {}).get("tiles") or []:
        try:
            out["tiles"][t["id"]] = _tile(t, st, at)
        except Exception as ex:
            out["tiles"][t["id"]] = {"id": t["id"], "type": t["type"], "title": t["title"], "error": str(ex)[:80]}
        tile = out["tiles"][t["id"]]
        if t["type"] == "network":
            out["net"] = {"up": tile.get("up")}
        if t["type"] == "air":
            hum = (tile.get("values") or {}).get("humidity")
            if hum is not None and t.get("dry_below") and hum < t["dry_below"]:
                out["alerts"].append(f"{t['title']}: the air is dry ({int(hum)}% humidity)")
            if tile.get("filter_life") is not None and tile["filter_life"] < 10:
                out["alerts"].append(f"{t['title']}: the purifier filter needs replacing")
            if with_history and t.get("history"):
                out.setdefault("history", {})[t["id"]] = {}
                for k in t["history"]:
                    e = (t.get("sensors") or {}).get(k)
                    if e:
                        try:
                            out["history"][t["id"]][k] = history(e)
                        except Exception:
                            pass

    out["controls"] = {e: st(e) for e in control_entities(cfg) if e in S}
    cams = []
    for c in cfg.get("cameras") or []:
        if c["entity"] not in S or st(c["entity"]) == "unavailable":
            continue
        act = st(c["activity_entity"]) if c.get("activity_entity") else None
        cams.append({"entity": c["entity"], "slug": c["slug"], "name": c["name"], "indoor": c["indoor"],
                     "last": act if act not in (None, "unknown", "unavailable") else None})
    out["cameras"] = sorted(cams, key=lambda x: x["last"] or "", reverse=True)
    out["pets"] = pets_view()
    return out


# ---------------------------------------------------------------- pets (written by pet_tracker.py)
def pet_state_path(name):
    return os.path.join(STATE, f"pet_{slugify(name)}.json")


def pet_photo_path(name):
    return os.path.join(STATE, f"pet_{slugify(name)}.jpg")


def pets_view():
    out = []
    if not feature("pet_tracker"):
        return out
    for p in config().get("pets") or []:
        try:
            j = json.load(open(pet_state_path(p["name"])))
        except Exception:
            j = {"status": "Tracker starting"}
        v = {k: j.get(k) for k in ("status", "status_note", "sightings", "checked", "seen_now")}
        v["name"] = p["name"]
        v["species"] = p["species"]
        v["has_photo"] = os.path.exists(pet_photo_path(p["name"]))
        out.append(v)
    return out


# ---------------------------------------------------------------- the allow-list, re-checked at home
def _bool(v):
    return isinstance(v, bool)


def _int_in(v, lo, hi):
    return isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi


def check_action(action_id, params):
    """Validate a command against household.actions. Returns (action, normalised params). Raises ValueError."""
    if not isinstance(params, dict):
        raise ValueError("bad params")
    a = next((x for x in config().get("actions") or [] if x.get("id") == action_id), None)
    if not a:
        raise ValueError("action not allowed")
    ents = (a.get("entities") or []) + (a.get("zones") or []) + ([a["entity"]] if a.get("entity") else [])
    if any(e.split(".")[0] in REFUSED_DOMAINS for e in ents):
        raise ValueError("that device type is never controllable from the hub")
    k = a["kind"]
    if k == "toggle":
        if not _bool(params.get("on")):
            raise ValueError("on must be true or false")
        return a, {"on": params["on"]}
    if k in ("climate_setpoint", "number_set"):
        if not _int_in(params.get("value"), a["min"], a["max"]):
            raise ValueError(f"value must be {a['min']}-{a['max']}")
        return a, {"value": params["value"]}
    if k == "irrigation_run":
        z, m = params.get("zone"), params.get("minutes")
        if not _int_in(z, 1, len(a["zones"])) or not _int_in(m, 1, a["max_minutes"]):
            raise ValueError(f"zone 1-{len(a['zones'])}, minutes 1-{a['max_minutes']}")
        return a, {"zone": z, "minutes": m}
    if k in ("scene", "script"):
        return a, {}
    raise ValueError("unknown action kind")


TOGGLE_SERVICES = {"media_player": ("media_play", "media_stop")}


def run_action(action_id, params):
    """Run one allow-listed action. Returns (entities to read back, expected state or None)."""
    a, p = check_action(action_id, params)
    k = a["kind"]
    if k == "toggle":
        by_domain = {}
        for e in a["entities"]:
            by_domain.setdefault(e.split(".")[0], []).append(e)
        for dom, ents in by_domain.items():
            on_svc, off_svc = TOGGLE_SERVICES.get(dom, ("turn_on", "turn_off"))
            ha(f"/api/services/{dom}/{on_svc if p['on'] else off_svc}", "POST", {"entity_id": ents})
        want = None if any(e.startswith("media_player.") for e in a["entities"]) else ("on" if p["on"] else "off")
        return a["entities"], want
    if k == "climate_setpoint":
        mode = ha(f"/api/states/{a['entity']}")["state"]
        if mode not in ("heat", "cool"):
            raise ValueError(f"the thermostat is in {mode} mode; only heat or cool take a single set point")
        ha("/api/services/climate/set_temperature", "POST", {"entity_id": a["entity"], "temperature": p["value"]})
        return [a["entity"]], None
    if k == "number_set":
        ha("/api/services/number/set_value", "POST", {"entity_id": a["entity"], "value": p["value"]})
        return [a["entity"]], None
    if k == "irrigation_run":
        # the controller (or your script) times the run itself, so it stops even if this computer goes offline
        dom, svc = a["service"].split(".", 1)
        zone = a["zones"][p["zone"] - 1]
        ha(f"/api/services/{dom}/{svc}", "POST", {"entity_id": zone, "duration": p["minutes"]})
        return [zone], None
    if k in ("scene", "script"):
        ha(f"/api/services/{k}/turn_on", "POST", {"entity_id": a["entity"]})
        return [], None
    raise ValueError("unknown action kind")


if __name__ == "__main__":
    # tiny CLI for install.sh / doctor: `common.py get hub.tablet_port`, `common.py check`
    if len(sys.argv) >= 3 and sys.argv[1] == "get":
        v = config()
        for part in sys.argv[2].split("."):
            v = v.get(part) if isinstance(v, dict) else None
        print("" if v is None else (json.dumps(v) if isinstance(v, (dict, list)) else v))
    elif len(sys.argv) >= 2 and sys.argv[1] == "check":
        config(); tz()
        print("config ok:", config().get("product_name"), "/", config()["timezone"])
    else:
        print(__doc__)
