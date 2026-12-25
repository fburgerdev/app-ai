#!/bin/sh
# Keeps the app on the Pi up to date with GitHub.
#
# Run by app-ai-update.timer every few minutes, and by the app itself (systemctl --user
# start app-ai-update) when Florian locked it for the update and nothing runs any more.
# When GitHub has something new it waits until Claude is not working on anything, pulls,
# installs, restarts the app, and checks that it came back. If it did not, it goes back to
# the version that ran before and leaves the new one alone until GitHub changes again.
#
# It never cuts off Claude's work by itself (Florian, 23-11-2026): until 23-11-2026 it
# restarted anyway after an hour. Now the page shows a line that a new version is there;
# "Update now" there leaves the file "force" here, and only that skips the waiting.
set -u
cd "$(dirname "$0")/.." || exit 1

PORT="${APP_AI_PORT:-$(node --input-type=module -e '
  import fs from "node:fs";
  import { CONFIG_FILE } from "./server/config.js";
  try { console.log(JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")).port || 4317); }
  catch (err) { if (err.code !== "ENOENT") throw err; console.log(4317); }
')}" || exit 1
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/app-ai-update"
mkdir -p "$STATE"
say() { echo "$(date '+%Y-%m-%d %H:%M:%S')  $*" | tee -a "$STATE/update.log"; }
health() { curl -fsS --max-time 5 "http://127.0.0.1:$PORT/api/health" 2>/dev/null; }

# "Update now" on the page: at once, whatever runs. Read first and used once, and only a
# fresh one counts: a click that came to nothing (GitHub out of reach, a version marked
# bad) must not cut off Claude's work at some later update nobody asked for.
FORCE=0
if [ -f "$STATE/force" ]; then
  [ -n "$(find "$STATE/force" -mmin -3 2>/dev/null)" ] && FORCE=1
  rm -f "$STATE/force"
fi

BRANCH="$(git symbolic-ref --quiet --short HEAD || echo main)"
REF="refs/remotes/origin/$BRANCH"
git fetch -q origin "+refs/heads/$BRANCH:$REF" || { say "could not reach GitHub"; exit 0; }
OLD="$(git rev-parse HEAD)" || exit 1
NEW="$(git rev-parse "$REF")" || exit 1
OLD_SHORT="$(git log -1 --format=%h "$OLD")" || exit 1
NEW_SHORT="$(git log -1 --format=%h "$NEW")" || exit 1
if [ "$FORCE" = 0 ] && [ -f "$STATE/bad" ] && [ "$(cat "$STATE/bad")" = "$NEW" ]; then exit 0; fi

# Asked once. An app that runs but does not answer (the Pi is busy) may be in the middle of
# Claude's work: no answer is not "idle", so this waits for the next run. Only an app that
# is not running at all is updated without asking it.
HEALTH="$(health)"
is_version() {
  printf '%s\n' "$1" | grep -q '"ok":true' &&
    printf '%s\n' "$1" | grep -Fq "\"version\":\"$2\""
}
if [ -n "$HEALTH" ] && ! systemctl --user is-active --quiet app-ai; then
  say "port $PORT answers, but app-ai.service is inactive. Stop the manually started app and start app-ai.service."
  exit 1
fi
if [ "$OLD" = "$NEW" ] && is_version "$HEALTH" "$NEW_SHORT"; then
  rm -f "$STATE/waiting-since" "$STATE/waiting-said"
  exit 0
fi
if [ "$FORCE" = 0 ] && [ -z "$HEALTH" ] && systemctl --user is-active --quiet app-ai; then
  say "new version ${NEW%"${NEW#???????}"} is waiting: the app did not answer"
  exit 0
fi

# Never restart while the night prune is in the middle of a part: that part would be lost.
# (Between parts, and while it waits for the usage limit, it picks up again after a restart.)
if [ "$FORCE" = 0 ] && echo "$HEALTH" | grep -q '"pruning":true'; then say "new version ${NEW%"${NEW#???????}"} is waiting: the night prune is running"; exit 0; fi

# Do not restart in the middle of Claude's work. The page offers to lock for the update.
if [ "$FORCE" = 0 ] && echo "$HEALTH" | grep -q '"busy":true'; then
  [ -f "$STATE/waiting-said" ] && [ "$(cat "$STATE/waiting-said")" = "$NEW" ] || { say "new version ${NEW%"${NEW#???????}"} is waiting: Claude is working"; echo "$NEW" > "$STATE/waiting-said"; }
  exit 0
fi
rm -f "$STATE/waiting-since" "$STATE/waiting-said"

install() { npm install --omit=dev --no-audit --no-fund >> "$STATE/update.log" 2>&1; }
restart() { systemctl --user restart app-ai; }
came_back() {
  i=0
  while [ "$i" -lt 12 ]; do
    sleep 5
    systemctl --user is-active --quiet app-ai && is_version "$(health)" "$1" && return 0
    i=$((i + 1))
  done
  return 1
}

if [ "$OLD" != "$NEW" ]; then
  say "updating $OLD_SHORT -> $NEW_SHORT"
  if ! git merge -q --ff-only "$REF"; then
    say "could not fast-forward (local changes on the Pi?). Nothing changed."
    echo "$NEW" > "$STATE/bad"
    exit 1
  fi
else
  say "starting app-ai.service on $NEW_SHORT"
fi
if install && restart && came_back "$NEW_SHORT"; then
  say "running $NEW_SHORT"
  rm -f "$STATE/bad"
  exit 0
fi

echo "$NEW" > "$STATE/bad"
if [ "$OLD" = "$NEW" ]; then
  say "$NEW_SHORT did not start under app-ai.service; see journalctl --user -u app-ai"
  exit 1
fi
say "the new version did not start; going back to $OLD_SHORT"
if git reset -q --hard "$OLD" && install && restart && came_back "$OLD_SHORT"; then
  say "back on $OLD_SHORT"
else
  say "the old version did not start either; see journalctl --user -u app-ai"
fi
exit 1
