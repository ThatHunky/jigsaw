#!/usr/bin/env bash
# Builds the Rust core to wasm and writes JS bindings into web/src/wasm.
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build --manifest-path core/Cargo.toml --release --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir web/src/wasm \
  core/target/wasm32-unknown-unknown/release/jigsaw_core.wasm
if [ -x web/node_modules/.bin/wasm-opt ]; then
  web/node_modules/.bin/wasm-opt -O3 --enable-bulk-memory --enable-nontrapping-float-to-int \
    --enable-sign-ext --enable-mutable-globals \
    web/src/wasm/jigsaw_core_bg.wasm -o web/src/wasm/jigsaw_core_bg.wasm
fi
ls -l web/src/wasm/jigsaw_core_bg.wasm | awk '{print "wasm:", $5, "bytes"}'
gzip -9 -c web/src/wasm/jigsaw_core_bg.wasm | wc -c | awk '{print "wasm gzipped:", $1, "bytes"}'
