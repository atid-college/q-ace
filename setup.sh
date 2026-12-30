#!/bin/sh
# Q-Ace setup: sh setup.sh   (see sh setup.sh --help)
command -v node >/dev/null 2>&1 || { echo "Node.js 22.13 or newer is required. Get it from https://nodejs.org"; exit 1; }
exec node "$(cd "$(dirname "$0")" && pwd)/packages/create-q-ace/setup.mjs" "$@"
