#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
OUTPUT_FILE="$ROOT_DIR/env-config.js"

FLASHCARD_APP_ENV=${FLASHCARD_APP_ENV:-local}
FLASHCARD_APP_URL=${FLASHCARD_APP_URL:-}
FLASHCARD_AUTH0_DOMAIN=${FLASHCARD_AUTH0_DOMAIN:-dev-qfub7jmadyctnphv.us.auth0.com}
FLASHCARD_AUTH0_CLIENT_ID=${FLASHCARD_AUTH0_CLIENT_ID:-hgcmHd9kMaJlgOIK9pHGFqsmtdvts86v}
FLASHCARD_AUTH0_AUDIENCE=${FLASHCARD_AUTH0_AUDIENCE:-https://cognito-api}
FLASHCARD_AUTH0_USE_REFRESH_TOKENS=${FLASHCARD_AUTH0_USE_REFRESH_TOKENS:-false}
case "$(printf '%s' "$FLASHCARD_AUTH0_USE_REFRESH_TOKENS" | tr '[:upper:]' '[:lower:]')" in
  1|true|yes)
    FLASHCARD_AUTH0_USE_REFRESH_TOKENS_LITERAL=true
    ;;
  *)
    FLASHCARD_AUTH0_USE_REFRESH_TOKENS_LITERAL=false
    ;;
esac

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
  flashcardAppBase: "${FLASHCARD_APP_BASE}",
  flashcardAuth: {
    domain: "${FLASHCARD_AUTH0_DOMAIN}",
    clientId: "${FLASHCARD_AUTH0_CLIENT_ID}",
    audience: "${FLASHCARD_AUTH0_AUDIENCE}",
    useRefreshTokens: ${FLASHCARD_AUTH0_USE_REFRESH_TOKENS_LITERAL}
  }
};
EOF

printf 'Wrote %s (%s -> %s)\n' "$OUTPUT_FILE" "$NORMALIZED_ENV" "$FLASHCARD_APP_BASE"
