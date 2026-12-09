#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
archive="${1:?Usage: xvfb-run -a dbus-run-session -- bash smoke-v2-linux-deb.sh PACKAGE LOG_DIRECTORY}"
logs="${2:?Provide a log directory.}"
display="${DISPLAY:?An X11 display is required.}"
session_bus="${DBUS_SESSION_BUS_ADDRESS:?Run the smoke test in a private D-Bus session.}"
mkdir -p "$logs"
logs="$(cd "$logs" && pwd -P)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/mana-linux-smoke.XXXXXXXX")"
package_root="$scratch/package"
data="$scratch/data"
app_pid=
backend_pid=

cleanup() {
  if [[ -n "$backend_pid" ]]; then kill "$backend_pid" 2>/dev/null || true; fi
  if [[ -n "$app_pid" ]]; then
    kill "$app_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
  fi
  if [[ -d "$package_root" ]]; then chmod -R u+w "$package_root"; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

fail() {
  echo "$*" | tee "$logs/failure.txt" >&2
  for log in "$logs/mana.stderr.log" "$data/logs/backend.log"; do
    if [[ -f "$log" ]]; then tail -60 "$log" >&2; fi
  done
  if [[ -f "$data/logs/backend.log" ]]; then cp "$data/logs/backend.log" "$logs/backend.log"; fi
  xwininfo -root -tree > "$logs/x11-windows.txt" 2>&1 || true
  exit 1
}

dpkg-deb --extract "$archive" "$package_root"
exe="$package_root/usr/bin/mana-desktop"
resources="$package_root/usr/lib/Mana"
node_binary="$resources/node_bin/node"
[[ -x "$exe" && -x "$node_binary" && -f "$resources/.installed" && -f "$resources/node-bot/server.js" ]] ||
  fail "The extracted Debian package is missing its executable, bundled Node, or backend."
# Model system-installed resources, which a regular app user cannot modify.
chmod -R a-w "$package_root"
renderer="$resources/sylphira/sylphira-embed"
if [[ -e "$renderer" || -n "${MANA_SYLPHIRA_BINARY:-}" || -n "${MANA_SYLPHIRA_SHA256:-}" ]]; then
  "$node_binary" "$script_dir/smoke-v2-sylphira.cjs" "$renderer" > "$logs/sylphira.log" 2>&1 ||
    { cat "$logs/sylphira.log" >&2; fail "Bundled Sylphira failed the protocol smoke test."; }
  cat "$logs/sylphira.log"
fi

mkdir -p "$data" "$scratch/home" "$scratch/cache" "$scratch/config" "$scratch/runtime" "$scratch/working-directory"
chmod 0700 "$scratch/runtime"
port="$("$node_binary" -e '
  const server = require("node:net").createServer();
  server.listen(0, "127.0.0.1", () => {
    console.log(server.address().port);
    server.close();
  });
')"
origin="tauri://localhost"
url="http://127.0.0.1:$port"
printf '{"backendBaseUrl":"%s","localOnly":true,"noCheckIns":true,"autoCheckUpdates":false,"firstRunWizardDismissed":true}\n' \
  "$url" > "$data/v2-settings.json"
touch "$data/mana.env"

# Launch away from the checkout with the VM's display but no checkout or Node overrides.
cd "$scratch/working-directory"
env -i HOME="$scratch/home" PATH="/usr/bin:/bin" TMPDIR="$scratch" \
  XDG_DATA_HOME="$data" XDG_CONFIG_HOME="$scratch/config" XDG_CACHE_HOME="$scratch/cache" XDG_RUNTIME_DIR="$scratch/runtime" \
  GDK_BACKEND=x11 DISPLAY="$display" XAUTHORITY="${XAUTHORITY:-}" DBUS_SESSION_BUS_ADDRESS="$session_bus" \
  MANA_USER_DATA_DIR="$data" MANA_ENV_FILE="$data/mana.env" PORT="$port" MANA_BIND_HOST=127.0.0.1 \
  MANA_ALLOW_REMOTE_AI=0 RETRIEVER_REQUIRED=0 TTS_PROVIDER=none \
  "$exe" > "$logs/mana.stdout.log" 2> "$logs/mana.stderr.log" &
app_pid=$!

for ((attempt = 0; attempt < 60; attempt++)); do
  kill -0 "$app_pid" 2>/dev/null || fail "Packaged Mana exited before backend readiness."
  listener="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true)"
  if [[ -n "$listener" ]]; then
    [[ "$listener" =~ ^[0-9]+$ ]] || fail "More than one process is listening on port $port."
    parent="$(ps -o ppid= -p "$listener" | tr -d '[:space:]')"
    executable="$(readlink -f "/proc/$listener/exe" || true)"
    if [[ "$parent" != "$app_pid" || "$executable" != "$node_binary" ]]; then
      fail "The port is not owned by the Node executable bundled in this Mana package."
    fi
    backend_pid="$listener"
    if curl --noproxy '*' --silent --fail --max-time 2 --header "Origin: $origin" \
       --dump-header "$scratch/health.headers" --output "$scratch/health.json" "$url/health" &&
       "$node_binary" -e 'if (require(process.argv[1]).ok !== true) process.exit(1)' "$scratch/health.json" &&
       tr -d '\r' < "$scratch/health.headers" | grep -Fxiq "Access-Control-Allow-Origin: $origin" &&
       xdotool search --all --onlyvisible --pid "$app_pid" --name '^Mana$' >/dev/null 2>&1; then
      break
    fi
  fi
  sleep 1
done
[[ "$attempt" -lt 60 ]] || fail "Expected a visible Mana window and its own backend ready for the desktop origin."
status="$(curl --noproxy '*' --silent --show-error --max-time 3 --header "Origin: $origin" \
  --output /dev/null --write-out '%{http_code}' "$url/sessions")"
[[ "$status" == 401 ]] || fail "Expected the packaged backend to require authentication for chat sessions."
kill -0 "$app_pid" 2>/dev/null || fail "Packaged Mana exited after backend readiness."
echo "Packaged Linux Mana showed its window, started its own bundled backend, and required authentication for /sessions."
