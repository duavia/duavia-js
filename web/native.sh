#!/bin/sh
set -eu
npm ci --omit=dev --ignore-scripts --prefer-offline --no-fund --no-audit
headers=${NODE_INCLUDE_DIR:-$(node -p "require('node:path').resolve(process.execPath, '../../include/node')")}
mkdir -p node_modules/unix-dgram/build/Release
c++ -O2 -std=c++20 -shared -fPIC -pthread -DNODE_GYP_MODULE_NAME=unix_dgram \
    -I"$headers" -Inode_modules/nan node_modules/unix-dgram/src/unix_dgram.cc \
    -o node_modules/unix-dgram/build/Release/unix_dgram.node
