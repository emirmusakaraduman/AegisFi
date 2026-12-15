#!/bin/sh
# RUSTC_WRAPPER that makes the wasm build the same on every operating system.
#
# Cargo mixes the output of `rustc -vV` (including the `host:` line) into the
# `-C metadata` hash of every crate. That changes the symbol hashes, and with them
# the order in which rustc emits the functions, so the same sources and the same
# toolchain gave a different wasm on Linux than on the Windows machine that
# deployed the testnet contracts (same size, different function order). Reporting
# the host of that machine here removes the difference. Everything else is passed
# through; the compile itself still targets wasm32v1-none.
#
# Cargo calls this as `wrapper rustc <args>`. If another wrapper (sccache) was in
# use, set AEGIS_INNER_WRAPPER to it and it is chained.
real="$1"
shift
if [ "$1" = "-vV" ]; then
  "$real" -vV | sed 's/^host: .*/host: x86_64-pc-windows-gnu/'
  exit 0
fi
if [ -n "$AEGIS_INNER_WRAPPER" ]; then
  exec "$AEGIS_INNER_WRAPPER" "$real" "$@"
fi
exec "$real" "$@"
