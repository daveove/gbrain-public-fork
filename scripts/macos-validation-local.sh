#!/bin/bash
set -euo pipefail

run_native_tests() (
  "$@" test --timeout=60000 test/native-lock.test.ts test/pglite-lock.test.ts test/local-ipc-path.test.ts

  export GBRAIN_CI_DISABLE_TEST_ENV_FILE=1
  export GBRAIN_TEST_REQUIRE_CASE_INSENSITIVE=1
  status=0
  for test_file in test/persistence-publication-native.serial.test.ts \
    test/persistence-git-publication.test.ts test/persistence-sync-origin-native.test.ts \
    test/backup-portability-native.serial.test.ts test/export-publication-native.test.ts \
    test/native-export-publication.test.ts; do
    "$@" --no-env-file test --timeout=180000 "$test_file" || status=1
  done
  exit "$status"
)

check_bun_version() {
  case "$1" in
    1.4.0|1.4.3) ;;
    *) echo "Use Bun 1.4.0 or 1.4.3 and install the frozen dependencies before running." >&2; exit 2 ;;
  esac
}

if [[ $# -eq 2 && "$1" == --rosetta ]]; then
  if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 || "$2" != /* || ! -x "$2" ]]; then
    echo "Run from an Apple Silicon shell and provide an absolute path to an executable x64 Bun." >&2
    exit 2
  fi
  cd "$(dirname "$0")/.."
  x64_bun=(/usr/bin/arch -x86_64 "$2")
  bun_version="$("${x64_bun[@]}" --version)"
  check_bun_version "$bun_version"
  "${x64_bun[@]}" --no-env-file -e '
    import { nativeLockCapability } from "./src/core/persistence/native-lock.ts";
    const { target } = await nativeLockCapability();
    if (process.arch !== "x64" || target !== "darwin-x64") {
      throw new Error("Expected darwin-x64 addon under x64 Bun, got " + target + " under " + process.arch);
    }
    console.log("Bun", Bun.version, "loaded", target);
  '
  run_native_tests "${x64_bun[@]}"
  "${x64_bun[@]}" scripts/native/compiled-smoke.ts
  exit 0
fi

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <release-tag> <path-to-published-darwin-arm64-binary> <trusted-release-sha256>" >&2
  echo "       $0 --rosetta <absolute-path-to-x64-bun>" >&2
  exit 2
fi

tag=$1
release_binary=$2
expected_sha256=${3#sha256:}
if [[ "$tag" != v[0-9]* || ! -f "$release_binary" ]]; then
  echo "Provide a version tag starting with v and an existing release binary." >&2
  exit 2
fi
if [[ ! "$expected_sha256" =~ ^[0-9a-f]{64}$ ]]; then
  echo "Provide the trusted release asset SHA-256 as 64 lowercase hex digits, optionally prefixed with sha256:." >&2
  exit 2
fi
if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  echo "Run this on Pollux or another Apple Silicon Mac." >&2
  exit 2
fi
cd_from="$(pwd -P)"
case "$release_binary" in
  /*) ;;
  *) release_binary="$cd_from/$release_binary" ;;
esac
cd "$(dirname "$0")/.."
base_ref=${GBRAIN_MIGRATION_BASE_REF:-origin/main}
if ! GBRAIN_MIGRATION_BASE_REF="$(git rev-parse --verify --quiet --end-of-options "${base_ref}^{commit}")"; then
  echo "Migration-order base ref '$base_ref' does not resolve to a local commit. Fetch the base branch or set GBRAIN_MIGRATION_BASE_REF to its locally available ref or commit SHA." >&2
  exit 2
fi
export GBRAIN_MIGRATION_BASE_REF
echo "Migration-order base: $base_ref ($GBRAIN_MIGRATION_BASE_REF)"

bun_version="$(bun --version)"
check_bun_version "$bun_version"

scratch="$(mktemp -d "${TMPDIR:-/tmp}/gbrain-macos-validation.XXXXXX")"
echo "Validation scratch directory: $scratch"
published="$scratch/gbrain-darwin-arm64"
cp "$release_binary" "$published"

# #5286: authenticate the scratch copy before executing it.
actual_sha256="$(shasum -a 256 < "$published")"
actual_sha256=${actual_sha256%% *}
if [[ "$actual_sha256" != "$expected_sha256" ]]; then
  echo "SHA-256 mismatch for $tag gbrain-darwin-arm64: expected $expected_sha256, got $actual_sha256." >&2
  exit 1
fi
echo "Verified release SHA-256: $actual_sha256"
codesign --verify --strict --verbose=2 "$published"
chmod +x "$published"
out="$("$published" --version)"
echo "Binary reports: $out"
case "$out" in
  "gbrain ${tag#v}") ;;
  *) echo "Binary version '$out' does not match release $tag." >&2; exit 1 ;;
esac

sw_vers
uname -m
cc -std=c11 native/locks/abi-check.c -o "$scratch/native-abi-check"

bun scripts/native/build.ts --target darwin-arm64 --output "$scratch/native-rebuilt"
bun scripts/native/build.ts --target darwin-x64 --output "$scratch/native-rebuilt"
bun scripts/native/verify.ts --rebuilt "$scratch/native-rebuilt"
run_native_tests bun

bun build --compile --no-compile-autoload-bunfig --outfile "$scratch/gbrain-native-validation" src/cli.ts
bun scripts/native/compiled-smoke.ts --binary "$scratch/gbrain-native-validation"
bun scripts/native/cli-persistence-smoke.ts --binary "$scratch/gbrain-native-validation"

bun test --timeout=60000 test/frontmatter-security.test.ts test/data-frontmatter.test.ts \
  test/authorization-boundaries.test.ts test/url-safety.test.ts test/guarded-http.test.ts \
  test/bundle-files-segments.test.ts
bun test --timeout=60000 test/guarded-http-tls.serial.test.ts
bun test --timeout=60000 test/colon-slug-windows-5032.test.ts test/cross-lane-5081-5032.test.ts
bun test --timeout=60000 test/fs-durable.test.ts test/persistence-windows-flush-5595.test.ts \
  test/bundle-files-windows-5475.test.ts test/init-packaged-skills-native.test.ts \
  test/auth-local-writer-dry-run.test.ts test/scripts/durable-flush-guard.test.ts \
  test/binary-self-update-durable-download.test.ts
bun test --timeout=120000 test/postgres-disconnect-bounded.test.ts
bun test --timeout=60000 test/backup-archive-roundtrip-5312.test.ts
bun test --timeout=300000 test/windows-hidden-console.test.ts test/spawn-windows-hide.test.ts \
  test/scripts/windows-hide-guard.test.ts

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
