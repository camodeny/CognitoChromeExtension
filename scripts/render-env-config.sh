#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
OUTPUT_FILE="$ROOT_DIR/env-config.js"

FLASHCARD_APP_ENV=${FLASHCARD_APP_ENV:-local}
FLASHCARD_APP_URL=${FLASHCARD_APP_URL:-}

case "$FLASHCARD_APP_ENV" in
  local|localhost)
    DEFAULT_URL="http://localhost:5173"
    NORMALIZED_ENV="local"
    ;;
  dev)
    DEFAULT_URL="https://test-cognito.pendergrass.dev"
    NORMALIZED_ENV="dev"
    ;;
  prod)
    DEFAULT_URL="https://cognito.pendergrass.dev"
    NORMALIZED_ENV="prod"
    ;;
  *)
    printf 'Unsupported FLASHCARD_APP_ENV: %s\n' "$FLASHCARD_APP_ENV" >&2
    exit 1
    ;;
esac

FLASHCARD_APP_BASE=${FLASHCARD_APP_URL:-$DEFAULT_URL}

cat >"$OUTPUT_FILE" <<EOF
globalThis.__JIMAKU_OVERLAY_ENV__ = {
  flashcardAppEnv: "${NORMALIZED_ENV}",
  flashcardAppBase: "${FLASHCARD_APP_BASE}"
};
EOF

printf 'Wrote %s (%s -> %s)\n' "$OUTPUT_FILE" "$NORMALIZED_ENV" "$FLASHCARD_APP_BASE"
