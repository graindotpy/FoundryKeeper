#!/bin/sh
# Copy the module into the folder bind-mounted into Foundry's Data/modules/foundrykeeper.
set -e
DEST=${1:-/work/foundry-modules/foundrykeeper}
cd "$(dirname "$0")/.."
mkdir -p "$DEST"
for d in scripts styles lang; do rm -rf "$DEST/$d"; cp -r "$d" "$DEST/"; done
cp module.json README.md "$DEST/" 2>/dev/null || cp module.json "$DEST/"
echo "deployed to $DEST"
