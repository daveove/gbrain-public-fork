#!/bin/bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <release-tag> <path-to-published-darwin-arm64-binary>" >&2
  exit 2
fi

tag=$1
release_binary=$2
if [[ "$tag" != v[0-9]* || ! -f "$release_binary" ]]; then
  echo "Provide a version tag starting with v and an existing release binary." >&2
  exit 2
fi
if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  echo "Run this on Pollux or another Apple Silicon Mac." >&2
  exit 2
fi
if [[ "$(bun --version)" != 1.4.3 ]]; then
  echo "Use Bun 1.4.3 and install the frozen dependencies before running." >&2
  exit 2
fi

scratch="$(mktemp -d "${TMPDIR:-/tmp}/gbrain-macos-validation.XXXXXX")"
echo "Validation scratch directory: $scratch"
cp "$release_binary" "$scratch/gbrain-darwin-arm64"
cd "$(dirname "$0")/.."

sw_vers
uname -m
cc -std=c11 native/locks/abi-check.c -o "$scratch/native-abi-check"

# #5604: exercise physical-root identity against real APFS metadata.
device="$(df "$scratch" | tail -1 | awk '{print $1}')"
personality="$(diskutil info "$device" | awk -F: '/File System Personality/ {gsub(/^ +/, "", $2); print $2}')"
echo "$scratch is on $device ($personality)"
case "$personality" in
  *APFS*) ;;
  *) echo "Expected APFS, found '$personality'." >&2; exit 1 ;;
esac
PROBE="$scratch" bun -e '
  const s = require("node:fs").statSync(process.env.PROBE, { bigint: true });
  console.log(JSON.stringify({ dev: String(s.dev), ino: String(s.ino), birthtime_ns: String(s.birthtimeNs) }));
  if (s.birthtimeNs === 0n || s.ino === 0n) { console.error("expected a real birth time and inode"); process.exit(1); }'
bun test --timeout=60000 test/persistence-physical-root-device.test.ts test/connector-physical-root-device.test.ts

# #5449: retain the harness receipt even on failure.
echo "Checkpoint receipt: $scratch/pglite-5449/result.json"
bun scripts/pglite-checkpoint-harness/supervisor.ts --dir "$scratch/pglite-5449" --fresh \
  --pages 2600 --page-kb 200 --min-store-gb 2 --stall-sec 600 --timeout-sec 3600

# #5286: verify and execute a scratch copy of the published release.
shasum -a 256 "$scratch/gbrain-darwin-arm64"
codesign --verify --strict --verbose=2 "$scratch/gbrain-darwin-arm64"
chmod +x "$scratch/gbrain-darwin-arm64"
out="$("$scratch/gbrain-darwin-arm64" --version)"
echo "Binary reports: $out"
case "$out" in
  "gbrain ${tag#v}") ;;
  *) echo "Binary version '$out' does not match release $tag." >&2; exit 1 ;;
esac

# #5810: use the system Bash for parsing and for the verify checks.
mkdir "$scratch/bash32"
ln -s /bin/bash "$scratch/bash32/bash"
export PATH="$scratch/bash32:$PATH"
export GBRAIN_BASH32=/bin/bash
export GBRAIN_TEST_BASH32_REQUIRE=1
export GBRAIN_VERIFY_TIMEOUT=240
export GBRAIN_VERIFY_MAX_PARALLEL=2
node -p '"default node heap limit MB " + require("v8").getHeapStatistics().heap_size_limit / 1048576'
bash -c 'printf "Bash %s\n" "$BASH_VERSION"'
bun run check:bash32
bun run verify
