#!/bin/sh
set -eu
cd "$(dirname "$0")"
target=${1:-aarch64-apple-ios-sim}
case "$target" in
  aarch64-apple-ios|aarch64-apple-ios-sim) ;;
  *) printf '%s\n' 'expected aarch64-apple-ios[-sim]' >&2; exit 2 ;;
esac
export CARGO_TARGET_DIR="$PWD/target"
if [ "$#" -gt 0 ]; then shift; fi
cargo +1.100.0 build --locked -j "${CARGO_BUILD_JOBS:-2}" --release --target "$target" "$@"
