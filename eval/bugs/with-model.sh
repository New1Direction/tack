#!/usr/bin/env bash
# Keep model downloads out of the working tree and expose no cloud credentials to clients.
set -euo pipefail
export PATH="${RUNNER_TEMP:?}/ollama/bin:$PATH"
export OLLAMA_MODELS="$RUNNER_TEMP/weights" OLLAMA_NO_CLOUD=1 OLLAMA_NUM_PARALLEL=1 OLLAMA_KEEP_ALIVE=30m
ollama serve >"$RUNNER_TEMP/server.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true' EXIT
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:11434/api/version
echo
if [[ "$1" == download ]]; then
  timeout 600 ollama pull "${MODEL:?}" >"$RUNNER_TEMP/download.log" 2>&1 || { echo "Model download failed"; exit 1; }
  ollama list
else
  bun eval/bugs/compare.ts "${MODEL:?}" run "$1" 20
fi
