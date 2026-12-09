#!/bin/sh
set -eu

invariant=
if [ "${1:-}" = "--expect-violation" ]; then
    invariant=${2:?expected invariant name}
    shift 2
fi
spec=${1:?usage: sh scripts/check-tla.sh [--expect-violation Name] Model.tla [Model.cfg]}
config=${2:-${spec%.tla}.cfg}
if [ -n "${XDG_CACHE_HOME:-}" ]; then
    cache="$XDG_CACHE_HOME/lane"
elif [ "$(uname -s)" = "Darwin" ]; then
    cache="$HOME/Library/Caches/lane"
else
    cache="$HOME/.cache/lane"
fi
jar=${TLA2TOOLS:-"$cache/tla2tools-1.7.4.jar"}
digest=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

check_jar() {
    if command -v shasum >/dev/null 2>&1; then
        printf '%s  %s\n' "$digest" "$1" | shasum -a 256 -c --status
    elif command -v sha256sum >/dev/null 2>&1; then
        printf '%s  %s\n' "$digest" "$1" | sha256sum -c --status
    else
        echo "ERROR: neither shasum nor sha256sum found to verify $1" >&2
        return 1
    fi
}

if [ ! -f "$jar" ] && [ -z "${TLA2TOOLS:-}" ]; then
    mkdir -p "$cache"
    curl -fLsS --retry 2 https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar -o "$scratch/tla2tools.jar"
    check_jar "$scratch/tla2tools.jar"
    mv "$scratch/tla2tools.jar" "$jar"
fi
if ! check_jar "$jar"; then
    echo "Expected TLC 1.7.4 at $jar. Set TLA2TOOLS to the release JAR or remove the damaged cache file." >&2
    exit 1
fi
jar=$(cd "$(dirname "$jar")" && pwd)/$(basename "$jar")
cp "$(dirname "$spec")"/*.tla "$scratch/"
cp "$config" "$scratch/model.cfg"
cd "$scratch"
set -- "${JAVA:-java}" -Xmx256m -Djava.io.tmpdir="$scratch" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 -config model.cfg "$(basename "$spec")"
if [ -z "$invariant" ]; then
    "$@"
else
    result=0
    "$@" >tlc.log 2>&1 || result=$?
    if [ "$result" -eq 12 ] && grep -Fxq -e "Error: Invariant $invariant is violated." -e "Error: Invariant $invariant is violated by the initial state:" tlc.log; then
        echo "Reproduced $invariant with $(basename "$config")"
    else
        cat tlc.log >&2
        echo "Expected TLC to violate $invariant, got status $result." >&2
        exit 1
    fi
fi
