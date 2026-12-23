#!/usr/bin/env bash
# Builds the Arc zero-copy helper (arcenc: plain libva) and the Node-API addon (dmabuf.node).
# `build.sh shim` also builds the optional GBM shim (gbmtile.c, only in the repository).
# Debian/Ubuntu: a C compiler plus libva-dev libdrm-dev libvulkan-dev. At run time: libva.so.2, libva-drm.so.2,
# libvulkan.so.1 and the VAAPI driver. Built against glibc 2.28 (zig cc -target x86_64-linux-gnu.2.28) one binary
# covers most distributions.
# Env: CC (default cc), NODE_INCLUDE (folder with node_api.h), SYSROOT (headers unpacked elsewhere, e.g. with dpkg -x),
# GLSLANG (glslangValidator; only needed after editing stillhash.comp, stillhash.spv.h is committed).
set -euo pipefail
cd "$(dirname "$0")"
CC=${CC:-cc}
NODE_INCLUDE=${NODE_INCLUDE:-$(node -p "require('node:path').resolve(process.execPath, '../../include/node')")}
INC=${SYSROOT:-}/usr/include
LIB=${LIBDIR:-/usr/lib/x86_64-linux-gnu}
lib() { ls "$LIB/$1".so* | head -1; }
FLAGS=(-std=gnu11 -O2 -g0 -Wall -I"$INC" -I"$INC/x86_64-linux-gnu" -I"$INC/libdrm")
if [ -n "${GLSLANG:-}" ]; then "$GLSLANG" -V --target-env vulkan1.1 --vn stillhash_spv stillhash.comp -o stillhash.spv.h; fi
$CC "${FLAGS[@]}" arcenc.c -o arcenc "$(lib libva)" "$(lib libva-drm)" -Wl,--allow-shlib-undefined
$CC "${FLAGS[@]}" -fPIC -shared -I"$NODE_INCLUDE" dmabuf.c -o dmabuf.node -ldl
if [ "${1:-}" = shim ]; then $CC "${FLAGS[@]}" -fPIC -shared gbmtile.c -o gbmtile.so -ldl; fi
