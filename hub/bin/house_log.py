#!/usr/bin/env python3
"""House history keeper. Hourly (launchd): copies Home Assistant's logbook (every state change and what caused it)
into ~/familyhub/state/house.db. Home Assistant's recorder keeps only about 10 days by default; this keeps more,
with guardrails: raw sensor rows are kept house_log.sensor_days (default 90) and the database is capped at
house_log.cap_mb (default 200 MB). Everything stays on this computer. Stdlib only.
Query:  sqlite3 ~/familyhub/state/house.db "select * from events order by ts desc limit 20"
"""
import os, sqlite3, sys, urllib.parse
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402

DB = os.path.join(C.STATE, "house.db")
SKIP = ("camera.", "update.", "button.")  # no images; firmware/button presses are noise
SCHEMA = """
create table if not exists events (
  ts text not null, entity_id text not null, state text, name text,
  ctx_user text, ctx_event text, ctx_domain text, ctx_service text, ctx_entity text, ctx_name text,
  unique (ts, entity_id, state));
create index if not exists events_entity_ts on events (entity_id, ts);
create table if not exists meta (k text primary key, v text);
"""


def main():
    if not C.feature("house_log"):
        return print("house_log feature is off")
    cfg = C.section("house_log")
    os.makedirs(C.STATE, exist_ok=True)
    db = sqlite3.connect(DB)
    db.executescript(SCHEMA)
    last = db.execute("select v from meta where k = 'cursor'").fetchone()
    end = datetime.now(timezone.utc)
    start = datetime.fromisoformat(last[0]) - timedelta(minutes=10) if last else end - timedelta(days=11)
    start = max(start, end - timedelta(days=11))  # after a long outage, never ask for more than HA keeps
    added = 0
    while start < end:  # one day per request keeps responses small
        stop = min(start + timedelta(days=1), end)
        q = f"/api/logbook/{urllib.parse.quote(start.isoformat())}?end_time={urllib.parse.quote(stop.isoformat())}"
        for e in C.ha(q, timeout=120):
            ent = e.get("entity_id") or ""
            if not ent or ent.startswith(SKIP):
                continue
            cur = db.execute(
                "insert or ignore into events values (?,?,?,?,?,?,?,?,?,?)",
                (e["when"], ent, e.get("state"), e.get("name"), e.get("context_user_id"),
                 e.get("context_event_type"), e.get("context_domain"), e.get("context_service"),
                 e.get("context_entity_id"), e.get("context_entity_id_name")))
            added += cur.rowcount
        start = stop
    db.execute("insert or replace into meta values ('cursor', ?)", (end.isoformat(),))
    db.commit()
    prune(db, cfg.get("sensor_days", 90), cfg.get("cap_mb", 200) * 1024 * 1024)
    total = db.execute("select count(*) from events").fetchone()[0]
    C.log("house_log", f"+{added} (total {total})")


def prune(db, sensor_days, cap_bytes):
    cutoff = (datetime.now(timezone.utc) - timedelta(days=sensor_days)).isoformat()
    gone = db.execute("delete from events where entity_id like 'sensor.%' and ts < ?", (cutoff,)).rowcount
    page = db.execute("pragma page_size").fetchone()[0]
    size = lambda: db.execute("pragma page_count").fetchone()[0] * page
    while size() > cap_bytes:
        chunk = max(100, db.execute("select count(*) from events").fetchone()[0] // 20)  # 5% per pass
        n = db.execute("delete from events where rowid in (select rowid from events order by "
                       "(entity_id like 'sensor.%') desc, ts limit ?)", (chunk,)).rowcount
        gone += n
        db.commit()
        db.execute("vacuum")
        if not n:
            break
    if gone:
        db.commit()
        db.execute("vacuum")  # give the space back to the disk


if __name__ == "__main__":
    try:
        main()
    except Exception as ex:
        C.log("house_log", f"failed: {ex}")
        sys.exit(1)
