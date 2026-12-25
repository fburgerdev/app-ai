#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
units=${XDG_CONFIG_HOME:-"$HOME/.config"}/systemd/user
marker='# Installed by app-ai deploy/linux/install-autostart.sh'
removed=false

for name in app-ai-update.timer app-ai-update.service app-ai.service; do
  file=$units/$name
  [[ -f "$file" && ! -L "$file" ]] || continue
  if ! cmp -s "$file" "$repo/deploy/$name" && [[ $(head -n 1 "$file") != "$marker" ]]; then
    printf 'Leaving custom unit %s in place.\n' "$file"
    continue
  fi
  case "$name" in
    app-ai-update.service) systemctl --user stop "$name" ;;
    *) systemctl --user disable --now "$name" ;;
  esac
  rm -- "$file"
  removed=true
done

if "$removed"; then
  systemctl --user daemon-reload
  printf 'Removed app-ai autostart.\n'
else
  printf 'No app-ai autostart units to remove.\n'
fi
