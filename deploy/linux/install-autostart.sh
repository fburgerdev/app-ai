#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
units=${XDG_CONFIG_HOME:-"$HOME/.config"}/systemd/user
marker='# Installed by app-ai deploy/linux/install-autostart.sh'
node=$(command -v node)
names=(app-ai.service app-ai-update.service app-ai-update.timer)

systemctl --user show-environment >/dev/null
for name in "${names[@]}"; do
  file=$units/$name
  if [[ -e "$file" || -L "$file" ]]; then
    if [[ -L "$file" ]] || { ! cmp -s "$file" "$repo/deploy/$name" && [[ $(head -n 1 "$file") != "$marker" ]]; }; then
      printf 'Custom unit already exists at %s. Installation stopped.\n' "$file" >&2
      exit 1
    fi
  fi
done

if [[ ! -d "$repo/node_modules" ]]; then
  (cd -- "$repo" && npm install --omit=dev --no-audit --no-fund)
fi

# ExecStart and Environment use systemd quoting and expand percent specifiers.
unit_arg() {
  local value=$1
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  value=${value//%/%%}
  printf '"%s"' "$value"
}

environment() {
  local name
  printf 'Environment=%s\n' "$(unit_arg "PATH=$PATH")"
  for name in APP_AI_PORT APP_AI_DATA XDG_DATA_HOME XDG_STATE_HOME; do
    if [[ -v "$name" ]]; then printf 'Environment=%s\n' "$(unit_arg "$name=${!name}")"; fi
  done
}

mkdir -p -- "$units"
{
  printf '%s\n' "$marker"
  sed '/^WorkingDirectory=/d; /^ExecStart=/d; /^\[Install\]/,$d' "$repo/deploy/app-ai.service"
  printf 'WorkingDirectory=%s\n' "${repo//%/%%}"
  printf 'ExecStart=:%s server/index.js\n' "$(unit_arg "$node")"
  environment
  printf '\n[Install]\nWantedBy=default.target\n'
} > "$units/app-ai.service"
{
  printf '%s\n' "$marker"
  sed '/^ExecStart=/d' "$repo/deploy/app-ai-update.service"
  printf 'ExecStart=:%s\n' "$(unit_arg "$repo/deploy/update.sh")"
  environment
} > "$units/app-ai-update.service"
{
  printf '%s\n' "$marker"
  cat "$repo/deploy/app-ai-update.timer"
} > "$units/app-ai-update.timer"

systemctl --user daemon-reload
systemctl --user enable --now app-ai.service app-ai-update.timer
printf 'app-ai is set to start at login. View its logs with journalctl --user -u app-ai.\n'
