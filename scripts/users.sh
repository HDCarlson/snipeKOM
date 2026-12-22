#!/usr/bin/env bash
# Lifetime unique snipeKOM users (initials only). Usage: scripts/users.sh [stack-name]
set -euo pipefail
STACK="${1:-snipekom}"
TABLE="$(aws cloudformation describe-stack-resource --stack-name "$STACK" --logical-resource-id Table \
  --query 'StackResourceDetail.PhysicalResourceId' --output text)"
INITIALS="$(aws dynamodb query --table-name "$TABLE" \
  --key-condition-expression 'pk = :p' --expression-attribute-values '{":p":{"S":"USERCOUNT"}}' \
  --projection-expression 'initials' --query 'Items[].initials.S' --output text)"
COUNT=$(printf '%s\n' $INITIALS | grep -c . || true)
echo "Unique users ever: $COUNT"
if [ "$COUNT" -gt 0 ]; then echo "Initials: $(printf '%s\n' $INITIALS | sort | tr '\n' ' ')"; fi
