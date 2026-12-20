#!/bin/bash
# Schedules tools/backup.mjs every night at 2:15 AM with launchd (macOS).
#   tools/install-backup.sh            install or update
#   tools/install-backup.sh --remove   stop the nightly backup
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="$(sed -n "s/^BACKUP_LABEL=//p" "$ROOT/.env" 2>/dev/null)"; LABEL="${LABEL:-local.meeting-notes-backup}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
OUT="$HOME/backups/meeting-notes"
launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
if [ "${1:-}" = "--remove" ]; then rm -f "$PLIST"; echo "Removed $LABEL"; exit 0; fi
NODE=/opt/homebrew/opt/node@24/bin/node
[ -x "$NODE" ] || NODE="$(command -v node)"
mkdir -p "$OUT" && chmod 700 "$OUT"
cat > "$PLIST" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$ROOT/tools/backup.mjs</string></array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>2</integer><key>Minute</key><integer>15</integer></dict>
  <key>StandardOutPath</key><string>$OUT/backup.log</string>
  <key>StandardErrorPath</key><string>$OUT/backup.log</string>
</dict></plist>
P
plutil -lint -s "$PLIST"
launchctl bootstrap "gui/$UID" "$PLIST"
echo "Installed $LABEL (2:15 AM every night)"
