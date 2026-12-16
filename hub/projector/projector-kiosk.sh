#!/bin/sh
# Keeps <public_url>/projector full-screen on the projector (any display that isn't the main one).
# Runs forever under launchd (<prefix>.projector-kiosk). Only touches its own browser profile.
# Usage: projector-kiosk.sh <url> <browser binary> <familyhub dir>
URL="$1"; CHROME="$2"; ROOT="$3"
BIN="$ROOT/bin/screens"
PROFILE="$ROOT/state/kiosk-profile"
LOG="$ROOT/state/logs/kiosk.log"
mkdir -p "$ROOT/state/logs"
log() { echo "$(date '+%F %T') $*" >> "$LOG"; tail -n 500 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"; }
running() { pgrep -f -- "--user-data-dir=$PROFILE" >/dev/null 2>&1; }
[ -x "$BIN" ] || { log "missing $BIN (run install.sh)"; exit 1; }
while :; do
  LINE=$("$BIN" 2>/dev/null | head -n 1)
  if [ -n "$LINE" ]; then
    if ! running; then
      X=$(echo "$LINE" | cut -f2); Y=$(echo "$LINE" | cut -f3)
      log "projector found: $LINE -> launching kiosk at $X,$Y"
      "$CHROME" --user-data-dir="$PROFILE" --no-first-run --no-default-browser-check \
        --window-position="$X,$Y" --kiosk --app="$URL" \
        --autoplay-policy=no-user-gesture-required --noerrdialogs --disable-session-crashed-bubble \
        >/dev/null 2>&1 &
    fi
  elif running; then
    log "no projector -> closing kiosk"
    pkill -f -- "--user-data-dir=$PROFILE"
  fi
  sleep 20
done
