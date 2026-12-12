#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
archive="${1:?Usage: smoke-v2-macos-app.sh ARCHIVE LOG_DIRECTORY}"
logs="${2:?Usage: smoke-v2-macos-app.sh ARCHIVE LOG_DIRECTORY}"
mkdir -p "$logs"
logs="$(cd "$logs" && pwd -P)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/mana-macos-smoke.XXXXXXXX")"
app_pid=
backend_pid=

cleanup() {
  # These are only the application launched below and its verified Node child.
  if [[ -n "$backend_pid" ]]; then
    kill "$backend_pid" 2>/dev/null || true
  fi
  if [[ -n "$app_pid" ]]; then
    kill "$app_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

fail() {
  echo "$*" | tee "$logs/failure.txt" >&2
  if [[ -f "$logs/mana.stderr.log" ]]; then tail -60 "$logs/mana.stderr.log" >&2; fi
  exit 1
}

ditto -x -k "$archive" "$scratch"
app="$scratch/Mana.app"
codesign --verify --deep --strict "$app"
name="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")"
exe="$app/Contents/MacOS/$name"
resources="$(cd "$app/Contents/Resources" && pwd -P)"
node_binary="$resources/node_bin/node"
[[ -x "$exe" && -x "$node_binary" && -f "$resources/node-bot/server.js" ]] ||
  fail "The extracted app is missing its executable, bundled Node, or backend."
renderer="$resources/sylphira/sylphira-embed"
if [[ -e "$renderer" || -n "${MANA_SYLPHIRA_BINARY:-}" || -n "${MANA_SYLPHIRA_SHA256:-}" ]]; then
  "$node_binary" "$script_dir/smoke-v2-sylphira.cjs" "$renderer" > "$logs/sylphira.log" 2>&1 ||
    { cat "$logs/sylphira.log" >&2; fail "Bundled Sylphira failed the protocol smoke test."; }
  cat "$logs/sylphira.log"
fi

data="$scratch/data"
mkdir -p "$data" "$scratch/home" "$scratch/working-directory"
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

# Launch outside the checkout and without overrides that could hide broken
# package discovery or cause it to run the runner's copy of Node.
cd "$scratch/working-directory"
env -i HOME="$scratch/home" CFFIXED_USER_HOME="$scratch/home" PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
  TMPDIR="${TMPDIR:-/tmp}" MANA_USER_DATA_DIR="$data" MANA_ENV_FILE="$data/mana.env" \
  PORT="$port" MANA_BIND_HOST=127.0.0.1 MANA_ALLOW_REMOTE_AI=0 RETRIEVER_REQUIRED=0 TTS_PROVIDER=none \
  "$exe" > "$logs/mana.stdout.log" 2> "$logs/mana.stderr.log" &
app_pid=$!

for ((attempt = 0; attempt < 60; attempt++)); do
  kill -0 "$app_pid" 2>/dev/null || fail "Packaged Mana exited before backend readiness."
  listener="$(/usr/sbin/lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true)"
  if [[ -n "$listener" ]]; then
    [[ "$listener" =~ ^[0-9]+$ ]] || fail "More than one process is listening on port $port."
    parent="$(ps -o ppid= -p "$listener" | tr -d '[:space:]')"
    executable_files="$(/usr/sbin/lsof -a -p "$listener" -d txt -Fn 2>/dev/null || true)"
    if [[ "$parent" != "$app_pid" ]] || ! grep -Fxq "n$node_binary" <<< "$executable_files"; then
      fail "The port is not owned by the Node executable bundled in this Mana app."
    fi
    backend_pid="$listener"
    if curl --noproxy '*' --silent --fail --max-time 2 --header "Origin: $origin" \
       --dump-header "$scratch/health.headers" --output "$scratch/health.json" "$url/health" &&
       "$node_binary" -e 'if (require(process.argv[1]).ok !== true) process.exit(1)' "$scratch/health.json" &&
       tr -d '\r' < "$scratch/health.headers" | grep -Fxiq "Access-Control-Allow-Origin: $origin"; then
      break
    fi
  fi
  sleep 1
done
[[ "$attempt" -lt 60 ]] || fail "The packaged backend did not become ready with the desktop origin allowed."
status="$(curl --noproxy '*' --silent --show-error --max-time 3 --header "Origin: $origin" \
  --output /dev/null --write-out '%{http_code}' "$url/sessions")"
[[ "$status" == 401 ]] || fail "Expected the packaged backend to require authentication for chat sessions."
kill -0 "$app_pid" 2>/dev/null || fail "Packaged Mana exited after backend readiness."
codesign --verify --deep --strict "$app"
echo "Packaged macOS Mana stayed running and its own bundled Node backend served /health and required authentication for /sessions."
