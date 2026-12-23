#!/usr/bin/env bash
# Prepares an isolated OpenCode instance for the live checks in test/live/README.md.
#
#   scripts/isolated.sh <dir> [--cloud-on] [--closed-local] [--cloud-entries] [--plugin <path>]
#                       [--slots <provider>=<n>[,<provider>=<n>...]] [--fake-host <url>]
#
# Creates <dir>/xdg/{config/opencode,data,state,cache} and writes
# <dir>/xdg/config/opencode/opencode.json (mode 600) holding:
#   - the `basalt` and `corridor-inference` provider blocks, copied at run time
#     from ~/.config/opencode/opencode.jsonc (override with TIER_ROUTER_SOURCE_CONFIG);
#     they are never printed;
#   - this plugin (or --plugin <path>) with test tiers, cloud: false unless
#     --cloud-on, no cloud entries unless --cloud-entries, codexHome=<dir>/codex and
#     historyPath=<dir>/state/history/consumption.sqlite, so neither the real Codex
#     login nor the real consumption DB is ever touched;
#   - provider `live-orchestrator`, a copy of `basalt` that --closed-local leaves open,
#     for the orchestrator (`-m live-orchestrator/qwen4-35b-a3b#low`);
#   - agents `mid` (tier/mid), `senior` (tier/senior) and `plain` (tier/plain).
# Then prints the exports to run OpenCode inside it. Always add --standalone.
#
#   --cloud-on      plugin option cloud: true (default: false; --cloud-off is accepted
#                   and changes nothing)
#   --closed-local  both local providers' base URLs point at a closed port
#   --plugin <path> load the plugin from <path> instead of this checkout
#   --cloud-entries give senior a cloud entry, `claude-agent/opus#high`, and add
#                   provider `claude-agent` with model `opus`, a copy of basalt,
#                   so the entry passes the registry check. Without it no tier has
#                   a cloud entry. With a Claude Code login present and --cloud-on
#                   the plugin would read Claude usage: never combine the two.
#   --slots <spec>  plugin option `slots`, e.g. --slots basalt=2,corridor-inference=1
#                   (default: none). Passed through as is; the plugin validates it.
#   --fake-host <url>
#                   point all model traffic and both hostStatus endpoints at one fake
#                   local server (scripts/fake-host.ts): basalt, corridor-inference
#                   AND live-orchestrator get baseURL <url>/v1, and the plugin gets
#                   hostStatus basalt <url>/slots (kind "slots") and
#                   corridor-inference <url>/api/events (kind "events"). Like the live
#                   config, so no GPU host and no cloud model is ever contacted.
#                   Overrides --closed-local for the three providers it names.
set -euo pipefail

usage() { echo "usage: $0 <dir> [--cloud-on] [--closed-local] [--cloud-entries] [--plugin <path>] [--slots <provider>=<n>,...] [--fake-host <url>]" >&2; exit 2; }
[ $# -ge 1 ] || usage
dir=$1; shift
repo=$(cd "$(dirname "$0")/.." && pwd -P)
plugin=$repo
cloud=false
closed=false
cloudEntries=false
slots=""
fake=""
while [ $# -gt 0 ]; do
  case $1 in
    --cloud-on) cloud=true ;;
    --cloud-off) cloud=false ;;
    --closed-local) closed=true ;;
    --cloud-entries) cloudEntries=true ;;
    --plugin) [ $# -ge 2 ] || usage; plugin=$2; shift ;;
    --slots) [ $# -ge 2 ] || usage; slots=$2; shift ;;
    --fake-host) [ $# -ge 2 ] || usage; fake=$2; shift ;;
    *) usage ;;
  esac
  shift
done

# Resolve <dir> before anything is created: the existing part with pwd -P (symlinks
# followed), the rest appended as is, and refuse it inside the repo.
target=$dir
case $target in /*) ;; *) target=$PWD/$target ;; esac
rest=""
while [ ! -d "$target" ]; do
  rest=/$(basename "$target")$rest
  target=$(dirname "$target")
done
case "$rest/" in */./*|*/../*) echo "refusing: <dir> has . or .. after its existing part" >&2; exit 1 ;; esac
target=$(cd "$target" && pwd -P)$rest
case "$target/" in "$repo/"*) echo "refusing: <dir> is inside the repo" >&2; exit 1 ;; esac
dir=$target

umask 077
mkdir -p "$dir"
chmod 700 "$dir"
mkdir -p "$dir/xdg/config/opencode" "$dir/xdg/data" "$dir/xdg/state" "$dir/xdg/cache"

SOURCE_CONFIG=${TIER_ROUTER_SOURCE_CONFIG:-$HOME/.config/opencode/opencode.jsonc} \
OUT=$dir/xdg/config/opencode/opencode.json \
PLUGIN=$plugin CLOUD=$cloud CLOSED=$closed CLOUD_ENTRIES=$cloudEntries CODEX_HOME_DIR=$dir/codex \
HISTORY_DB=$dir/state/history/consumption.sqlite SLOTS=$slots FAKE=$fake \
bun -e '
const { renameSync, chmodSync, writeFileSync } = require("node:fs")
const env = process.env
const src = Bun.JSONC.parse(await Bun.file(env.SOURCE_CONFIG).text())
const fake = env.FAKE === "" ? undefined : env.FAKE.replace(/\/+$/, "")
const fakeBase = fake === undefined ? undefined : `${fake}/v1`
const providers = {}
for (const id of ["basalt", "corridor-inference"]) {
  const block = src.providers?.[id]
  if (!block) { console.error(`provider "${id}" not found in the source config`); process.exit(1) }
  providers[id] = structuredClone(block)
  if (fakeBase !== undefined) providers[id].settings = { ...providers[id].settings, baseURL: fakeBase }
  else if (env.CLOSED === "true") providers[id].settings = { ...providers[id].settings, baseURL: "http://127.0.0.1:9/v1" }
}
// The orchestrator runs on its own copy of basalt, never closed and not in any tier.
// --fake-host points it at the fake server too, so no orchestrator turn reaches a real host.
providers["live-orchestrator"] = { ...structuredClone(src.providers.basalt), name: "live orchestrator" }
if (fakeBase !== undefined) providers["live-orchestrator"].settings = { ...providers["live-orchestrator"].settings, baseURL: fakeBase }
// "basalt=2,corridor-inference=1" → { basalt: 2, "corridor-inference": 1 }; a value that is not a number stays a string.
const slots = {}
for (const pair of (env.SLOTS ?? "").split(",").filter((x) => x !== "")) {
  const eq = pair.indexOf("=")
  if (eq <= 0) { console.error("--slots takes <provider>=<n>[,<provider>=<n>...]"); process.exit(2) }
  const v = pair.slice(eq + 1)
  slots[pair.slice(0, eq)] = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v
}
if (env.CLOUD_ENTRIES === "true") {
  const b = structuredClone(src.providers.basalt)
  providers["claude-agent"] = { ...b, name: "fake claude-agent (basalt)", models: { opus: Object.values(b.models)[0] } }
}
const config = {
  $schema: src.$schema,
  providers,
  plugins: [{
    package: env.PLUGIN,
    options: {
      cloud: env.CLOUD === "true",
      codexHome: env.CODEX_HOME_DIR,
      historyPath: env.HISTORY_DB,
      ...(Object.keys(slots).length > 0 ? { slots } : {}),
      // Like the live config: basalt reports its busy count as slots, corridor streams
      // in-flight requests; both point at the fake server when --fake-host is given.
      ...(fake !== undefined ? { hostStatus: {
        basalt: { url: `${fake}/slots`, kind: "slots" },
        "corridor-inference": { url: `${fake}/api/events`, kind: "events" },
      } } : {}),
      tiers: {
        mid: { models: ["basalt/qwen4-35b-a3b#low", "corridor-inference/qwen4-35b-a3b"] },
        plain: { models: ["corridor-inference/qwen4-35b-a3b"] }, // no variant: OpenCode reports "default"
        senior: {
          models: env.CLOUD_ENTRIES === "true" ? [{ model: "claude-agent/opus#high", ceiling: 90 }] : [],
          fallback: "basalt/qwen4-35b-a3b#low",
        },
      },
    },
  }],
  agents: {
    mid: { mode: "subagent", model: "tier/mid", description: "Tier mid (live check)" },
    senior: { mode: "subagent", model: "tier/senior", description: "Tier senior (live check)" },
    plain: { mode: "subagent", model: "tier/plain", description: "Tier plain (live check)" },
  },
}
const tmp = `${env.OUT}.tmp`
writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 })
chmodSync(tmp, 0o600)
renameSync(tmp, env.OUT)
'

cat <<EOF
export XDG_CONFIG_HOME='$dir/xdg/config'
export XDG_DATA_HOME='$dir/xdg/data'
export XDG_STATE_HOME='$dir/xdg/state'
export XDG_CACHE_HOME='$dir/xdg/cache'
unset OPENCODE_SESSION_ID OPENCODE_SERVER OPENCODE_CONFIG OPENCODE_CONFIG_CONTENT
EOF
