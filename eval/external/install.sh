#!/usr/bin/env bash
# Only on the disposable Linux runner. Clients never see the runner home.
set -euo pipefail
export BENCH_CLIENTS="${RUNNER_TEMP:?}/clients"
echo "BENCH_CLIENTS=$BENCH_CLIENTS" >> "${GITHUB_ENV:?}"
sudo apt-get update -qq
sudo apt-get install -y bubblewrap socat
bun install --frozen-lockfile
mkdir -p "$BENCH_CLIENTS"
npm install --prefix "$BENCH_CLIENTS" --no-audit --no-fund --loglevel=error \
  @earendil-works/pi-coding-agent@1.2.0 @openai/codex@0.177.3 @anthropic-ai/claude-code@2.1.346
