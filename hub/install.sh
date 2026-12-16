#!/bin/bash
# Family Hub: install (or update) the home-computer side on macOS.
#
#   hub/install.sh [--config path/to/household.json] [--dry-run] [--uninstall] [--yes]
#
# What it does (safe to run again any time; it only changes what is missing or out of date):
#   1. checks prerequisites (macOS, python3 3.9+, curl, launchctl; swiftc/ffmpeg only if a feature needs them)
#   2. validates the household config (node scripts/doctor.mjs --offline when node is available)
#   3. copies the hub scripts, web pages and your config into the install dir (default ~/familyhub)
#   4. creates missing secret files in ~/.config/familyhub (mode 0600), asking on stdin without echo
#   5. renders the launchd agents for the features you turned on, loads them, prints their status
# --dry-run   change nothing: render the plists into a temp folder and print what would happen
# --uninstall unload and remove the agents (keeps your install dir, config and secrets; prints how to remove them)
# It never prints a secret.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
KIT="$(cd "$HERE/.." && pwd)"
CONFIG="$KIT/config/household.json"
DRY=0; UNINSTALL=0; YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --config) CONFIG="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --yes|-y) YES=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
run() { if [ "$DRY" = 1 ]; then say "  [dry-run] $(printf '%s ' "$@" | sed "s#$HOME#~#g")"; else "$@"; fi; }

[ -f "$CONFIG" ] || die "no config at $CONFIG. Copy config/household.example.json to config/household.json and fill it in (see AGENTS.md phase 0)."
CONFIG="$(cd "$(dirname "$CONFIG")" && pwd)/$(basename "$CONFIG")"

# ---------------------------------------------------------------- 1. prerequisites
step "Prerequisites"
OS="$(uname -s)"
if [ "$OS" != "Darwin" ]; then
  [ "$DRY" = 1 ] || die "the hub installer supports macOS (launchd). On Linux, run the same scripts from systemd timers; see docs/ARCHITECTURE.md."
  say "  not macOS: continuing because this is a dry run"
fi
PY="$(command -v python3 || true)"
[ -x /usr/bin/python3 ] && PY=/usr/bin/python3
[ -n "$PY" ] || die "python3 not found (macOS: xcode-select --install)"
"$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' || die "python3 3.9 or newer is required"
command -v curl >/dev/null || die "curl not found"
if [ "$OS" = "Darwin" ]; then command -v launchctl >/dev/null || die "launchctl not found"; fi
say "  python3: $PY ($("$PY" -c 'import sys; print("%d.%d" % sys.version_info[:2])'))"

cfg() { FAMILYHUB_CONFIG="$CONFIG" "$PY" "$HERE/bin/common.py" get "$1"; }
feature() { [ "$(cfg "features.$1")" = "True" ]; }

# ---------------------------------------------------------------- 2. config
step "Config"
"$PY" -c 'import json,sys; json.load(open(sys.argv[1]))' "$CONFIG" || die "$CONFIG is not valid JSON"
if command -v node >/dev/null; then
  node "$KIT/scripts/doctor.mjs" --config "$CONFIG" --offline --quiet --config-only || die "config check failed (see above). Fix it, then run this again."
else
  say "  node not found: skipping the full schema check (run scripts/doctor.mjs on a computer with node)"
fi
PRODUCT="$(cfg product_name)"; TZNAME="$(cfg timezone)"
[ -n "$TZNAME" ] || die "timezone is required in $CONFIG"
ROOT_CFG="$(cfg hub.install_dir)"; ROOT_CFG="${ROOT_CFG:-~/familyhub}"
ROOT="${ROOT_CFG/#\~/$HOME}"
PREFIX="$(cfg hub.launchd_prefix)"; PREFIX="${PREFIX:-com.familyhub}"
HA_URL="$(cfg home_assistant.base_url)"; [ -n "$HA_URL" ] || die "home_assistant.base_url is required"
PUBLIC_URL="$(cfg public_url)"
PUSH_S="$(cfg hub.push_interval_sec)"; PUSH_S="${PUSH_S:-600}"
POLL_S="$(cfg hub.poll_interval_sec)"; POLL_S="${POLL_S:-30}"
PET_S="$(cfg pet_tracker.interval_sec)"; PET_S="${PET_S:-300}"
TRMNL_S="$(cfg trmnl.interval_sec)"; TRMNL_S="${TRMNL_S:-1800}"
BROWSER="$(cfg projector.kiosk_browser)"; BROWSER="${BROWSER:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
DETECTOR="$(cfg pet_tracker.detector)"; DETECTOR="${DETECTOR:-yolo}"
SECRETS="$HOME/.config/familyhub"
AGENTS_DIR="$HOME/Library/LaunchAgents"
say "  $PRODUCT · $TZNAME · install dir $ROOT_CFG · agents $PREFIX.*"

# job name | kind (interval|keepalive) | interval | feature gate (always = no gate) | command
JOBS=()
add_job() { JOBS+=("$1|$2|$3|$4|$5"); }
LAN="/usr/bin/curl -s -m5 -o /dev/null '$HA_URL/'"
add_job home-push     interval  "$PUSH_S"  always      "$LAN ; '$PY' '$ROOT/bin/home_bridge.py' push"
add_job home-commands interval  "$POLL_S"  always      "$LAN ; '$PY' '$ROOT/bin/home_bridge.py' poll"
add_job house-log     interval  3600       house_log   "$LAN ; '$PY' '$ROOT/bin/house_log.py'"
add_job pet-tracker   interval  "$PET_S"   pet_tracker "$LAN ; '$PY' '$ROOT/bin/pet_tracker.py'"
add_job trmnl-feed    interval  "$TRMNL_S" trmnl       "$LAN ; '$PY' '$ROOT/bin/push_trmnl.py'"
add_job tablet        keepalive 0          tablet      "$LAN ; exec '$PY' '$ROOT/bin/tablet_server.py'"
add_job wall-page     keepalive 0          wall_page   "$LAN ; exec '$PY' '$ROOT/bin/wall_server.py'"
add_job projector-kiosk keepalive 0        projector   "exec /bin/sh '$ROOT/projector/projector-kiosk.sh' '${PUBLIC_URL%/}/projector' '$BROWSER' '$ROOT'"

wanted() { [ "$1" = always ] || feature "$1"; }

unload() {  # $1 = label
  if [ "$OS" = "Darwin" ] && launchctl print "gui/$(id -u)/$1" >/dev/null 2>&1; then
    run launchctl bootout "gui/$(id -u)/$1" || true
  fi
}

# ---------------------------------------------------------------- uninstall
if [ "$UNINSTALL" = 1 ]; then
  step "Uninstall"
  for j in "${JOBS[@]}"; do
    name="${j%%|*}"; label="$PREFIX.$name"; plist="$AGENTS_DIR/$label.plist"
    unload "$label"
    [ -f "$plist" ] && run rm -f "$plist" && say "  removed $label"
  done
  say ""
  if [ "$DRY" = 1 ]; then say "(dry run: nothing was changed)"; else say "Agents removed. Your files were kept:"; fi
  say "  $ROOT_CFG          (scripts, config copy, state: pet sightings, house log)"
  say "  ~/.config/familyhub   (secrets)"
  say "Delete them yourself if you want them gone: rm -r $ROOT_CFG ~/.config/familyhub"
  exit 0
fi

# ---------------------------------------------------------------- 3. copy files
step "Files"
copy() {  # src dst [mode]
  if [ "$DRY" = 1 ]; then say "  [dry-run] copy $(basename "$1") -> ${2/#$HOME/~}"; return; fi
  if [ ! -f "$2" ] || ! cmp -s "$1" "$2"; then install -m "${3:-644}" "$1" "$2"; say "  updated ${2/#$HOME/~}"; fi
}
for d in "$ROOT" "$ROOT/bin" "$ROOT/web" "$ROOT/projector" "$ROOT/config" "$ROOT/state" "$ROOT/state/logs" "$ROOT/models"; do
  [ -d "$d" ] || run mkdir -p "$d"
done
for f in "$HERE"/bin/*.py; do copy "$f" "$ROOT/bin/$(basename "$f")" 755; done
copy "$HERE/web/tablet.html" "$ROOT/web/tablet.html"
copy "$HERE/web/wall.html" "$ROOT/web/wall.html"
copy "$KIT/app/public/tiles.js" "$ROOT/web/tiles.js"
copy "$HERE/projector/projector-kiosk.sh" "$ROOT/projector/projector-kiosk.sh" 755
copy "$CONFIG" "$ROOT/config/household.json" 600

# Swift helpers (compiled locally; binaries are never shipped in the kit)
build_swift() {  # name
  local src="$HERE/swift/$1.swift" out="$ROOT/bin/$1"
  if [ -x "$out" ] && [ "$out" -nt "$src" ]; then return; fi
  command -v swiftc >/dev/null || { say "  WARNING: swiftc not found; install Xcode command line tools to build $1"; return; }
  run swiftc -O "$src" -o "$out" && say "  built bin/$1"
}
if feature projector; then build_swift screens; fi
if feature pet_tracker && [ "$DETECTOR" = apple_vision ]; then build_swift animaldetect; fi
if feature pet_tracker && [ "$DETECTOR" = yolo ]; then
  if [ ! -x "$ROOT/petenv/bin/python" ]; then
    run "$PY" -m venv "$ROOT/petenv"
    run "$ROOT/petenv/bin/pip" install --quiet onnxruntime numpy pillow
  fi
  [ -f "$ROOT/models/yolo11s.onnx" ] || say "  NOTE: put a YOLO11 ONNX model at $ROOT_CFG/models/yolo11s.onnx (see docs/HARDWARE.md; check its license), or set pet_tracker.detector to apple_vision"
  command -v ffmpeg >/dev/null || say "  note: ffmpeg not found; the pet tracker will use still snapshots only (brew install ffmpeg for motion-clip frames)"
fi

# ---------------------------------------------------------------- 4. secrets
step "Secrets (~/.config/familyhub, mode 0600)"
[ -d "$SECRETS" ] || run mkdir -p "$SECRETS"
[ "$DRY" = 1 ] || chmod 700 "$SECRETS"
ask_secret() {  # file prompt [generate]
  local path="$SECRETS/$1" val=""
  if [ -s "$path" ]; then
    [ "$DRY" = 1 ] || chmod 600 "$path"
    say "  $1: present"; return
  fi
  if [ "$DRY" = 1 ]; then say "  [dry-run] would ask for $1 ($2)"; return; fi
  if [ "${3:-}" = generate ]; then
    printf '  %s\n  Press Enter to generate a random one, or paste it (input hidden): ' "$2"
  else
    printf '  %s (input hidden): ' "$2"
  fi
  IFS= read -r -s val || true; printf '\n'
  if [ -z "$val" ] && [ "${3:-}" = generate ]; then val="$("$PY" -c 'import secrets; print(secrets.token_urlsafe(32))')"; fi
  [ -n "$val" ] || die "$1 is required"
  ( umask 077; printf '%s' "$val" > "$path" )
  chmod 600 "$path"; val=""
  say "  $1: saved"
}
ask_secret ha_token "Home Assistant long-lived access token (HA > your profile > Security > Long-lived access tokens)"
ask_secret home_push_secret "HOME_PUSH_SECRET: the same value as the app's HOME_PUSH_SECRET env var" generate
if feature tablet; then ask_secret tablet_key "Wall-tablet access key" generate; fi
if feature trmnl; then ask_secret trmnl_webhook "TRMNL private plugin webhook URL"; fi
say "  If you generated HOME_PUSH_SECRET here, give the same value to the app without printing it:"
say "    vercel env add HOME_PUSH_SECRET production < ~/.config/familyhub/home_push_secret"

# ---------------------------------------------------------------- 5. launchd agents
step "Background jobs"
OUT_DIR="$AGENTS_DIR"
if [ "$DRY" = 1 ]; then OUT_DIR="${TMPDIR:-/tmp}/familyhub-dryrun"; mkdir -p "$OUT_DIR"; fi
[ -d "$OUT_DIR" ] || run mkdir -p "$OUT_DIR"
render() {  # template label name interval command out
  "$PY" - "$@" <<'PYEOF'
import sys
from xml.sax.saxutils import escape
tmpl, label, name, interval, command, root, out = sys.argv[1:8]
s = open(tmpl).read()
for k, v in {"LABEL": label, "NAME": name, "INTERVAL": interval, "COMMAND": command, "ROOT": root}.items():
    s = s.replace("{{" + k + "}}", escape(v))
assert "{{" not in s, "unrendered placeholder"
open(out, "w").write(s)
PYEOF
}
RENDERED=()
for j in "${JOBS[@]}"; do
  IFS='|' read -r name kind interval gate command <<<"$j"
  label="$PREFIX.$name"; plist="$OUT_DIR/$label.plist"
  if ! wanted "$gate"; then
    if [ "$DRY" = 0 ] && [ -f "$AGENTS_DIR/$label.plist" ]; then unload "$label"; rm -f "$AGENTS_DIR/$label.plist"; say "  $name: feature off, removed"; fi
    continue
  fi
  tmp="$OUT_DIR/.$label.tmp"
  render "$HERE/launchd/$kind.plist.tmpl" "$label" "$name" "$interval" "$command" "$ROOT" "$tmp"
  if [ "$DRY" = 1 ]; then mv "$tmp" "$plist"; RENDERED+=("$plist"); say "  [dry-run] rendered $label"; continue; fi
  plutil -lint "$tmp" >/dev/null || die "rendered plist for $name is invalid"
  if [ -f "$plist" ] && cmp -s "$tmp" "$plist" && launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
    rm -f "$tmp"; say "  $name: up to date"; continue
  fi
  unload "$label"
  mv "$tmp" "$plist"; chmod 644 "$plist"
  launchctl bootstrap "gui/$(id -u)" "$plist" && say "  $name: loaded"
done

if [ "$DRY" = 1 ]; then
  step "Dry run: rendered plists in $OUT_DIR"
  for p in "${RENDERED[@]}"; do say "  $(basename "$p")"; done
  say ""; say "--- $(basename "${RENDERED[0]}") ---"; cat "${RENDERED[0]}"
  exit 0
fi

# ---------------------------------------------------------------- status
step "Status"
launchctl list | awk -v p="$PREFIX." 'NR==1 || index($3, p)==1 {printf "  %-8s %-6s %s\n", $1, $2, $3}'
say ""
say "Logs: $ROOT_CFG/state/logs/   ·   re-run this script any time after editing config/household.json"
if feature tablet; then
  say "Wall tablet: http://$(scutil --get LocalHostName 2>/dev/null || hostname).local:$(cfg hub.tablet_port || echo 8081)/?k=<tablet key>"
  say "  (copy the key with: pbcopy < ~/.config/familyhub/tablet_key  ; it is never printed)"
fi
