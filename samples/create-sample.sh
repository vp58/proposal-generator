#!/usr/bin/env bash
# Create and publish the synthetic sample proposal, then print its public URL.
#
# Prerequisites:
#   - The Worker is running (npm run dev) or deployed.
#   - An API key is exported as PROPOSAL_API_KEY (see README "Create your first API key").
#
# Usage:
#   export PROPOSAL_API_KEY=psprop_...
#   BASE_URL=http://localhost:8787 bash samples/create-sample.sh
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:8787}"
: "${PROPOSAL_API_KEY:?Set PROPOSAL_API_KEY to a psprop_ key first}"
HERE="$(cd "$(dirname "$0")" && pwd)"

echo "Creating sample proposal at ${BASE_URL} ..."
CREATE=$(curl -sf -X POST "${BASE_URL}/api/proposals" \
  -H "Authorization: Bearer ${PROPOSAL_API_KEY}" \
  -H "Content-Type: application/json" \
  --data @"${HERE}/sample-proposal.json")

json_field() { # $1 = field name; reads JSON on stdin, tolerates pretty-printing
  sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" | head -1
}
PROP_ID=$(printf '%s' "$CREATE" | json_field id)
SLUG=$(printf '%s' "$CREATE" | json_field slug)

if [ -z "$PROP_ID" ]; then
  echo "Create failed. Response:"; printf '%s\n' "$CREATE"; exit 1
fi

echo "Publishing ${PROP_ID} ..."
curl -sf -X POST "${BASE_URL}/api/proposals/${PROP_ID}/publish" \
  -H "Authorization: Bearer ${PROPOSAL_API_KEY}" >/dev/null

echo "Done. View the rendered proposal at:"
echo "  ${BASE_URL}/p/${SLUG}"
