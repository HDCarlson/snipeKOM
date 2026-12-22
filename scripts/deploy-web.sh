#!/usr/bin/env bash
# Uploads web/ (and the year recap at /recap/) to the stack's S3 bucket and invalidates CloudFront.
# Usage: scripts/deploy-web.sh [stack-name]   (default: snipekom)
set -euo pipefail
STACK="${1:-snipekom}"
out() {
  aws cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
BUCKET="$(out WebBucketName)"
DIST="$(out DistributionId)"
cd "$(dirname "$0")/.."
aws s3 sync web/ "s3://$BUCKET/" --delete --exclude 'recap/*'
if [ -d recap/web ]; then   # the year recap is private and only present in local checkouts
  aws s3 sync recap/web/ "s3://$BUCKET/recap/" --delete --exclude 'config.json'
  aws s3 cp recap/hosted-config.json "s3://$BUCKET/recap/config.json" --content-type application/json
fi
aws cloudfront create-invalidation --distribution-id "$DIST" --paths '/*' --query 'Invalidation.Id' --output text
echo "Deployed to $(out SiteUrl)"
