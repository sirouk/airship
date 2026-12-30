#!/usr/bin/env bash
set +x
set -euo pipefail

if [[ $# != 1 || ( "$1" != "chutes" && "$1" != "venice" ) || ! -t 0 || ! -t 1 ]]; then
  echo 'Run in a private terminal: bash scripts/test-encrypted-turn.sh chutes|venice' >&2
  exit 2
fi
if [[ -n "${DEBUG:-}" || -n "${NODE_DEBUG:-}" ]]; then
  echo 'Disable debug logging before running a live turn.' >&2
  exit 2
fi
cd "$(dirname "$0")/.."
read -r -p "Exact encrypted $1 model ID: " turn_model
[[ -n "$turn_model" ]] || exit 2
echo 'This sends one potentially billable request: "Reply with only the word OK."'
read -r -p 'Type RUN to continue: ' turn_consent
[[ "$turn_consent" == RUN ]] || exit 2
read -rs -p "Temporary $1 API key (hidden): " turn_key
echo
[[ -n "$turn_key" ]] || exit 2

export AIRSHIP_LIVE_ENCRYPTED_TURN="$1"
if [[ "$1" == chutes ]]; then
  export AIRSHIP_LIVE_CHUTES_MODEL="$turn_model"
  export AIRSHIP_LIVE_CHUTES_KEY="$turn_key"
else
  export AIRSHIP_LIVE_VENICE_MODEL="$turn_model"
  export AIRSHIP_LIVE_VENICE_KEY="$turn_key"
fi
unset turn_key
exec node_modules/.bin/vitest run src/inference/providers/encrypted-turn.live.test.ts --maxWorkers=1
