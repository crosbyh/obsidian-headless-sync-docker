#!/bin/sh
# Interactive helper: logs in to Obsidian and prints the resulting auth token.
# Usage: docker run --rm -it <image> get-token

set -e

echo ""
echo "=== obsidian-headless: Get Auth Token ==="
echo ""
echo "Log in to your Obsidian account."
echo "You will be prompted for your email, password, and MFA code (if enabled)."
echo ""

# `ob login` only reports the account when it has a valid token already, and
# signs out and deletes one that is not valid before it prompts. So log in with
# no token, on an empty state directory: any token found there is new, and the
# saved one is replaced only once the login has succeeded.
unset OBSIDIAN_AUTH_TOKEN OBSIDIAN_AUTH_TOKEN_FILE
CONFIG="${XDG_CONFIG_HOME:-/data/config}"
mkdir -p "$CONFIG/obsidian-headless"
# Beside the real state, so that replacing the saved token is an atomic rename.
LOGIN=$(mktemp -d "$CONFIG/get-token.XXXXXX")
trap 'rm -rf "$LOGIN"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

XDG_CONFIG_HOME="$LOGIN" ob login

NEW_TOKEN_FILE="$LOGIN/obsidian-headless/auth_token"
if [ ! -s "$NEW_TOKEN_FILE" ]; then
  echo "ERROR: ob login finished, but saved no token." >&2
  exit 1
fi
TOKEN=$(cat "$NEW_TOKEN_FILE")
mv -f "$NEW_TOKEN_FILE" "$CONFIG/obsidian-headless/auth_token"

echo ""
echo "==========================================="
echo ""
echo "Your OBSIDIAN_AUTH_TOKEN:"
echo ""
echo "  $TOKEN"
echo ""
echo "Add this to your .env file:"
echo "  OBSIDIAN_AUTH_TOKEN=$TOKEN"
echo ""
echo "If you use OBSIDIAN_AUTH_TOKEN_FILE, put only the token in that file instead."
echo ""
echo "==========================================="
