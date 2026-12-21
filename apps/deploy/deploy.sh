#!/bin/sh
# Deploys tentacles with the values in .env.<name>.local: pnpm run deploy <name>
set -eu

cd "$(dirname "$0")/../.."

name="${1:-}"

if [ -z "$name" ] || [ "$name" = development ] || [ ! -f ".env.$name.local" ]; then
  echo "Usage: pnpm run deploy <name>, with the deploy's values in .env.<name>.local" >&2
  echo "Deploys on this machine:" >&2
  find . -maxdepth 1 -name '.env.*.local' ! -name '.env.development.local' |
    sed 's|^\./\.env\.\(.*\)\.local$|  \1|' >&2

  exit 1
fi

# The shell's values win over the file's, and a Claude Code session with the plugin has
# TENTACLES_API_KEY set to the key of the deploy it talks to, so every declared variable is dropped.
for variable in $(sed -n 's/^\([A-Z_]*\)=.*/\1/p' .env.schema); do
  unset "$variable"
done

APP_ENV="$name" exec pnpm exec varlock run -- pnpm --filter @tentacles/deploy run deploy
