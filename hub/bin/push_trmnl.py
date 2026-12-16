#!/usr/bin/env python3
"""Family calendar -> TRMNL e-paper display.

Reads the calendars listed in home_assistant.calendar_entities (Home Assistant's Google Calendar entities)
and pushes today + the next 6 days to a TRMNL private-plugin webhook. Stdlib only. Safe to run repeatedly
(each run replaces the data). Secret: ~/.config/familyhub/trmnl_webhook. DRY_RUN=1 prints instead of POSTing.
"""
import json, os, sys, urllib.request
from datetime import datetime, date, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402

MARK = {"family": "●", "kids": "◆", "holiday": "○", "other": "·"}


def fmt_time(dt):
    return f"{dt.hour % 12 or 12}:{dt.minute:02d}"


def clip(s, n):
    s = (s or "").strip()
    return s if len(s) <= n else s[: n - 1].rstrip() + "…"


def parse(v, allday, zone):
    if allday:
        return datetime.combine(date.fromisoformat(v), datetime.min.time(), zone)
    return datetime.fromisoformat(v)


def main():
    if not C.feature("trmnl") and not os.environ.get("DRY_RUN"):
        return print("trmnl feature is off")
    zone = C.tz()
    now = datetime.now(zone)
    evs = []
    for e in C.calendar_events(days=7):
        evs.append({"s": parse(e["start"], e["allday"], zone), "e": parse(e["end"], e["allday"], zone),
                    "all_day": e["allday"], "mark": MARK.get(e["kind"], "·"), "title": e["title"], "loc": e["loc"]})
    evs.sort(key=lambda x: (not x["all_day"], x["s"]))

    def on_day(ev, d):
        ds = datetime.combine(d, datetime.min.time(), zone)
        return ev["s"] < ds + timedelta(days=1) and ev["e"] > ds

    today = []
    for ev in evs:
        if not on_day(ev, now.date()):
            continue
        if ev["all_day"]:
            today.append({"time": "All day", "mark": ev["mark"], "title": clip(ev["title"], 40), "meta": clip(ev["loc"], 60)})
        else:
            meta = f"{fmt_time(ev['s'])}–{fmt_time(ev['e'])}" + (f" · {ev['loc']}" if ev["loc"] else "")
            today.append({"time": fmt_time(ev["s"]), "mark": ev["mark"], "title": clip(ev["title"], 40), "meta": clip(meta, 60)})
    today = today[:6]
    week = []
    for i in range(1, 7):
        d = now.date() + timedelta(days=i)
        day = [ev for ev in evs if on_day(ev, d)]
        items = [{"mark": ev["mark"], "time": "All day" if ev["all_day"] else fmt_time(ev["s"]), "title": clip(ev["title"], 34)} for ev in day[:4]]
        if len(day) > 4:
            items.append({"mark": "", "time": "", "title": f"+{len(day) - 4} more"})
        week.append({"dow": d.strftime("%a"), "date": d.strftime("%b ") + str(d.day), "events": items})
    payload = {"merge_variables": {"title": C.config().get("product_name", "Family Hub"), "day_name": now.strftime("%A"),
                                   "date_label": now.strftime("%B ") + str(now.day), "updated": fmt_time(now) + now.strftime(" %p"),
                                   "today": today, "week": week}}
    body = json.dumps(payload, ensure_ascii=False).encode()
    if len(body) > 5000:  # TRMNL webhook limit (free tier)
        for w in week:
            w["events"] = w["events"][:2]
        body = json.dumps(payload, ensure_ascii=False).encode()
    if os.environ.get("DRY_RUN"):
        print(json.dumps(payload, ensure_ascii=False, indent=1)); print(len(body), "bytes"); return
    req = urllib.request.Request(C.secret("trmnl_webhook"), data=body, method="POST",
                                 headers={"Content-Type": "application/json", "User-Agent": "familyhub-trmnl/1.0"})
    with urllib.request.urlopen(req, timeout=20) as r:
        C.log("trmnl", f"pushed {len(body)} bytes, HTTP {r.status} ({len(today)} today, {sum(len(w['events']) for w in week)} this week)")


if __name__ == "__main__":
    main()
