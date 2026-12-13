#!/usr/bin/env bash
# Copies the built plugin into a vault's plugin folder.
# Usage: VAULT=/path/to/vault npm run deploy   (defaults to ~/Desktop/vault)
set -euo pipefail
VAULT="${VAULT:-$HOME/Desktop/vault}"
DEST="$VAULT/.obsidian/plugins/bases-drag-reorder"
cd "$(dirname "$0")/.."
if [ ! -f main.js ]; then
	echo "main.js not found — run 'npm run build' first." >&2
	exit 1
fi
mkdir -p "$DEST"
cp main.js manifest.json styles.css "$DEST/"
echo "Installed to $DEST"
echo "Enable 'Drag to Reorder for Bases' in Obsidian community plugins (disable any other Bases row-order plugin first)."
