#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
set -euo pipefail

# Reuse the pinned toolchain provisioned by build-etebase-client-16kb.sh.
# Keep these comparison libraries out of the app, the AAR and the upload staging area.
cd "$(dirname "$0")/.."
source scripts/reproducible-build-contract.sh
ss_require_clean_toolchain_env
ss_canonical_rust_env
work=$(mktemp -d "${RUNNER_TEMP:?}/sync-core.XXXXXXXX")
trap 'rm -r -- "$work"' EXIT
export CARGO_TARGET_DIR="$work/target"
build=(cargo "+$SILENTSUITE_RELEASE_RUST_TOOLCHAIN" build --manifest-path sync-core/jni/Cargo.toml --release --locked --offline)

# A successful cross-build alone cannot detect a mismatched Java method signature.
"${build[@]}"
javac -d "$work" sync-core/jni/RustSyncPolicy.java
java -Xcheck:jni -Djava.library.path="$CARGO_TARGET_DIR/release" -cp "$work" io.silentsuite.sync.syncadapter.RustSyncPolicy

bin="${ANDROID_NDK_HOME:?}/toolchains/llvm/prebuilt/linux-x86_64/bin"
lib=libsilentsuite_sync_jni.so
build_android() {
    local abi=$1 target=$2 clang=$3
    RUSTFLAGS="-Clinker=$bin/$clang -Clink-arg=-Wl,-z,max-page-size=16384 -Clink-arg=-Wl,-z,common-page-size=16384" \
        "${build[@]}" --target "$target"
    mkdir -p "$work/jni/$abi"
    cp "$CARGO_TARGET_DIR/$target/release/$lib" "$work/jni/$abi/"
}
build_android arm64-v8a aarch64-linux-android aarch64-linux-android21-clang
build_android armeabi-v7a armv7-linux-androideabi armv7a-linux-androideabi21-clang
build_android x86 i686-linux-android i686-linux-android21-clang
build_android x86_64 x86_64-linux-android x86_64-linux-android21-clang

(cd "$work" && zip -qr comparison.zip jni)
python3 scripts/verify-native-16kb.py --require-lib "$lib" --require-android-ndk-major "$lib=28" "$work/comparison.zip"
