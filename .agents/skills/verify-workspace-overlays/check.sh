#!/bin/sh
set -eu
nsh test .agents/skills/verify-workspace-overlays/overlays.test.ts
nsh test tests/workspace-canvas.test.tsx --filter 'Escape dismisses Export'
