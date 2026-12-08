#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
dir=.agents/skills/verify-asset-generation
sh scripts/check-tla.sh "$dir/AssetGeneration.tla" "$dir/AssetGeneration.cfg"
sh scripts/check-tla.sh --expect-violation EndpointReady "$dir/AssetGeneration.tla" "$dir/KeyOnlyReadiness.cfg"
sh scripts/check-tla.sh --expect-violation CorrectProviderProtocol "$dir/AssetGeneration.tla" "$dir/Historical.cfg"
for filter in assets_ops::tests paths::tests::ai_asset_settings \
    streamable_http_compiles_asset_prompt_and_gates_generate_asset
do
    cargo test --locked --manifest-path ext/core/Cargo.toml --lib "$filter"
done
nsh test tests/race-and-settings.test.tsx --filter "Settings AI Assets tab"
