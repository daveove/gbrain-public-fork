# Local macOS validation on Pollux

Run macOS checks locally on Pollux, the fleet Mac (DAV-8574). GitHub-hosted
macOS capacity is reserved for the Darwin release build.

Use Node.js, Xcode Command Line Tools, and frozen dependencies
(`bun install --frozen-lockfile --ignore-scripts`). Use Bun 1.4.3 for the
primary run and repeat with Bun 1.4.0 for coverage of both supported versions.
Put the pinned Zig 0.14.1 compiler on `PATH` or set `ZIG` to its absolute path.
Prepare it with `bun scripts/native/setup-toolchain.ts --dir .context/native-toolchain`,
which checks the pinned compiler archive digest.

The migration-order check needs the PR's base commit locally. It defaults to
`origin/main`. If that is the base branch, populate it while online with
`git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main`.
For another base, set `GBRAIN_MIGRATION_BASE_REF` to its local ref or commit SHA.
Validation exits before running checks if the base cannot be resolved.

From the intended repository's GitHub release metadata, record the `digest`
for the `gbrain-darwin-arm64` asset of the exact tag being tested. For example,
on a connected machine:

```sh
gh api "repos/daveove/gbrain/releases/tags/$tag" \
  --jq '.assets[] | select(.name == "gbrain-darwin-arm64") | .digest'
```

Carry the published binary and that independently obtained SHA-256 to Pollux.
Use the recorded digest as the third argument:

```sh
scripts/macos-validation-local.sh "$tag" /path/to/gbrain-darwin-arm64 "$release_sha256"
```

The script requires the release copy to match the independently obtained
SHA-256 before it verifies the signature and executes the version check
(#5286). Signature verification accepts the valid ad hoc signature produced
by the Bun release build.

Pollux rebuilds both Darwin native addons with Zig and compares their bytes
to the checked-in prebuilds. It compiles the ABI check against the Darwin SDK
and runs the native lock, IPC, data-safety, compiled CLI persistence, and
security-regression tests on Apple Silicon. Use a case-insensitive volume for
the native data-safety tests. The script also checks real APFS device identity
(#5604), runs the PGLite checkpoint harness against a store of at least 2 GiB
(#5449), and runs the Bash 3.2 parse guard and `bun run verify` under
`/bin/bash` (#5810). Allow several GiB of scratch space and up to an hour for
the checkpoint harness alone. The script prints and retains the scratch
directory and harness receipt for inspection.

For Intel runtime coverage, install Rosetta on Pollux and stage the macOS x64
Bun 1.4.0 and 1.4.3 executables at separate paths before running offline.
Install the frozen dependencies in the checkout and run both commands from
an Apple Silicon shell on a case-insensitive volume:

```sh
scripts/macos-validation-local.sh --rosetta /path/to/bun-1.4.0-darwin-x64
scripts/macos-validation-local.sh --rosetta /path/to/bun-1.4.3-darwin-x64
```

Each run launches Bun with `arch -x86_64` and asserts that the native lock
loader opens the `darwin-x64` addon. It runs the same native lock, PGLite lock,
IPC, and native data-safety tests as the Apple Silicon run, then compiles and
runs the x64 lock smoke probe.
