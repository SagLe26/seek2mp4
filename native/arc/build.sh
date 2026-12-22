#!/usr/bin/env bash
# Builds the Arc zero-copy helper (arcenc), the Node-API addon (dmabuf.node) and the VRAM-only GBM shim (gbmtile.so).
# Debian/Ubuntu: a C compiler plus libavcodec-dev libavfilter-dev libavutil-dev libva-dev libdrm-dev libvulkan-dev.
# Env: CC (default cc), NODE_INCLUDE (folder with node_api.h), SYSROOT (headers unpacked elsewhere, e.g. with dpkg -x).
set -euo pipefail
cd "$(dirname "$0")"
CC=${CC:-cc}
NODE_INCLUDE=${NODE_INCLUDE:-$(node -p "require('node:path').resolve(process.execPath, '../../include/node')")}
INC=${SYSROOT:-}/usr/include
LIB=${LIBDIR:-/usr/lib/x86_64-linux-gnu}
lib() { ls "$LIB/$1".so* | head -1; }
FLAGS=(-O2 -g0 -I"$INC" -I"$INC/x86_64-linux-gnu" -I"$INC/libdrm")
$CC "${FLAGS[@]}" -Wno-deprecated-declarations arcenc.c -o arcenc \
  "$(lib libavcodec)" "$(lib libavfilter)" "$(lib libavutil)" "$(lib libva)" -Wl,--allow-shlib-undefined
$CC "${FLAGS[@]}" -fPIC -shared -I"$NODE_INCLUDE" dmabuf.c -o dmabuf.node -ldl
$CC "${FLAGS[@]}" -fPIC -shared gbmtile.c -o gbmtile.so -ldl
