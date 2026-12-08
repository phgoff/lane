#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
chmod +x .githooks/pre-commit .githooks/pre-push scripts/verify.sh scripts/check-models.sh
git config core.hooksPath .githooks
echo "Installed local git hooks (.githooks/pre-commit, .githooks/pre-push)."
