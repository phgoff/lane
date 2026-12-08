#!/bin/sh
set -eu
dir=.agents/skills/verify-project-publication
sh scripts/check-tla.sh "$dir/Model.tla" "$dir/Model.cfg"
sh scripts/check-tla.sh --expect-violation ListedProjectsAreComplete "$dir/Model.tla" "$dir/Historical.cfg"
cargo test --locked --manifest-path ext/core/Cargo.toml --lib project_publication
cargo test --locked --manifest-path ext/core/Cargo.toml --lib duplicate_project_copies_pages
