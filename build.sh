#!/usr/bin/env bash
# Builds web/game.wasm and serves the game at http://localhost:8080.
#   ./build.sh          build, then serve
#   ./build.sh --test   run the Blood tests first
#   ./build.sh --only   build without serving
set -euo pipefail
cd "$(dirname "$0")"

export PATH="$HOME/.blood/bin:$PATH"
command -v blood >/dev/null || { echo "blood not found: see https://blood-lang.org" >&2; exit 1; }
if ! command -v "${BLOOD_WASM_LD:-wasm-ld}" >/dev/null; then
    echo "wasm-ld not found: brew install llvm lld" >&2
    exit 1
fi

serve=1
for arg in "$@"; do
    case "$arg" in
        --test) blood test ;;
        --only) serve=0 ;;
        *) echo "usage: ./build.sh [--test] [--only]" >&2; exit 2 ;;
    esac
done

# Without `--emit cdylib` the module links but exports none of the iob_* functions.
blood build --target wasm32-unknown-unknown --emit cdylib --opt z -o web/game.wasm

if [ "$serve" = 1 ]; then
    echo "Isle of Blood: http://localhost:8080"
    exec python3 -m http.server 8080 -d web
fi
