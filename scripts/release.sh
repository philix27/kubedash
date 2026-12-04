#!/usr/bin/env bash
# Builds a signed release of kubedash and prepares it for GitHub Releases.
#
#   scripts/release.sh            build into ./release/ only
#   scripts/release.sh --publish  also create the GitHub release (needs `gh`)
#
# Before running: bump "version" in src-tauri/tauri.conf.json (and keep
# package.json / src-tauri/Cargo.toml in step). The updater only offers
# versions higher than the installed one.
#
# The update signing key is read from ~/.tauri/kubedash.key (override with
# KUBEDASH_UPDATE_KEY). Installed apps only accept updates signed with it.
set -euo pipefail
cd "$(dirname "$0")/.."

REPO="philix27/kubedash"
KEY_FILE="${KUBEDASH_UPDATE_KEY:-$HOME/.tauri/kubedash.key}"
BUNDLES="${BUNDLES:-app,dmg}"
PUBLISH=false
[[ "${1:-}" == "--publish" ]] && PUBLISH=true

[[ -f "$KEY_FILE" ]] || { echo "Update signing key not found: $KEY_FILE" >&2; exit 1; }
VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
TAG="v$VERSION"

export TAURI_SIGNING_PRIVATE_KEY="$(cat "$KEY_FILE")"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"

echo "==> Building kubedash $VERSION (universal: Apple Silicon + Intel)"
npm run tauri -- build --target universal-apple-darwin --bundles "$BUNDLES"

BUNDLE="src-tauri/target/universal-apple-darwin/release/bundle"
ARCHIVE="$BUNDLE/macos/kubedash.app.tar.gz"
[[ -f "$ARCHIVE" && -f "$ARCHIVE.sig" ]] || { echo "Updater archive or signature missing in $BUNDLE/macos" >&2; exit 1; }

OUT="release/$TAG"
rm -rf "$OUT" && mkdir -p "$OUT"
cp "$ARCHIVE" "$OUT/kubedash.app.tar.gz"
FILES=("$OUT/kubedash.app.tar.gz")
DMG="$BUNDLE/dmg/kubedash_${VERSION}_universal.dmg"
if [[ -f "$DMG" ]]; then
  cp "$DMG" "$OUT/"
  FILES+=("$OUT/$(basename "$DMG")")
fi

# What installed apps read to learn about this release. One universal build
# serves both architectures.
SIGNATURE="$(cat "$ARCHIVE.sig")" VERSION="$VERSION" \
URL="https://github.com/$REPO/releases/download/$TAG/kubedash.app.tar.gz" \
node -e '
  const { SIGNATURE: signature, URL: url, VERSION: version } = process.env;
  const platform = { signature, url };
  process.stdout.write(JSON.stringify({
    version,
    pub_date: new Date().toISOString(),
    platforms: { "darwin-aarch64": platform, "darwin-x86_64": platform },
  }, null, 2) + "\n");
' > "$OUT/latest.json"
FILES+=("$OUT/latest.json")

echo "==> Release files in $OUT:"
ls -lh "$OUT"

if $PUBLISH; then
  command -v gh >/dev/null || { echo "Install the GitHub CLI first: brew install gh" >&2; exit 1; }
  echo "==> Publishing $TAG to github.com/$REPO"
  gh release create "$TAG" "${FILES[@]}" --repo "$REPO" --title "kubedash $VERSION" --generate-notes
  echo "Published. Installed apps will offer $VERSION at their next check."
else
  cat <<MSG

Not published. To publish, either:
  - run: scripts/release.sh --publish   (needs the GitHub CLI: brew install gh), or
  - create release "$TAG" at https://github.com/$REPO/releases/new and upload
    every file in $OUT. It must not be a draft or pre-release.
MSG
fi
