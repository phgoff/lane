#!/bin/sh
set -eu
cd "$(dirname "$0")/../../.."
sh scripts/check-tla.sh .agents/skills/verify-chat-queue/ChatQueue.tla
nsh test tests/chat-turn-queue.test.tsx --filter "a new chat queues"
nsh test tests/chat-turn-steer.test.tsx --filter "Command-Enter queues"
nsh test tests/chat-turn-handoff.test.tsx --filter "switching agents shows one pending context handoff"
