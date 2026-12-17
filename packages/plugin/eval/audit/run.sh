#!/bin/sh
# Bundles eval/audit/cli.ts and runs it: eval/audit/run.sh audit --team <id> --agent <id> | tally ... | calibrate ... (see cli.ts).
set -e
cd "$(dirname "$0")/../.."
mkdir -p eval-dist
npx esbuild eval/audit/cli.ts --bundle --platform=node --format=esm --target=node22 --packages=external --outfile=eval-dist/audit.mjs --log-level=warning
exec node eval-dist/audit.mjs "$@"
