# Hardware

Nothing here is required beyond Home Assistant and one always-on computer. Buy only what the household will use,
and confirm prices before ordering anything.

## Core

- **Home Assistant**: a dedicated HA appliance, or HA OS on a small spare machine or VM.
- **Hub computer**: an always-on Mac (any recent Mac mini, or an old laptop on power with "prevent sleep"
  enabled). The scripts are Python stdlib; the installer uses launchd. 8 GB of RAM is plenty, more if you run the
  YOLO pet detector often.

## Devices the dashboard understands (through Home Assistant)

- Thermostat (`climate.*`), air purifier/sensor (`sensor.*_pm2_5`, `fan.*`), lights and switches, sound machines
  or speakers (`media_player.*`), sprinkler controller (zone switches + a rain-delay `number`), EV charger or
  energy sensors, router WAN status and speed sensors, cameras (`camera.*`).
- Anything else HA exposes can go in a `devices` or `sensors` tile.

## Screens

- **Wall tablet**: any tablet with a browser on the home network (the `tablet` page).
- **Paper-like / e-ink tablet**: the calendar-only `wall_page` is designed for it.
- **TRMNL**: an e-paper display fed by a private-plugin webhook.

## Desk projector (optional)

- A small LED projector mounted above the desk, connected to the hub as a second display.
- A USB webcam looking at the same area (1080p is enough; ~1 fps streaming is used for live help).
- Some webcams only appear to the browser while their vendor's camera software is running.
- Mirror the projector rather than sharing a 4K desktop; a 4K shared screen makes the hub feel slow.

## Pet detection models

- `detector: "apple_vision"`: built into macOS, free, no download. Good for close, well-lit views.
- `detector: "yolo"`: better on small, distant animals. Export a YOLO11 model to ONNX at 640×640
  (for example with the Ultralytics tools) and put it at `~/familyhub/models/yolo11s.onnx`. **Ultralytics models
  and code are AGPL-3.0**: check that license fits your use; this kit does not ship any model file.
