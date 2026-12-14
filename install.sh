#!/bin/sh
set -eu

REPO="${TACK_REPO:-New1Direction/tack}"
INSTALL_DIR="${TACK_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${TACK_VERSION:-latest}"

uname_s="$(uname -s)"
uname_m="$(uname -m)"

case "$uname_s" in
  Darwin) os="darwin" ;;
  Linux) os="linux" ;;
  *)
    echo "error: unsupported OS '$uname_s' (Tack supports macOS and Linux)" >&2
    exit 1
    ;;
esac

case "$uname_m" in
  arm64|aarch64) arch="arm64" ;;
  x86_64|amd64) arch="x64" ;;
  *)
    echo "error: unsupported architecture '$uname_m' (Tack supports arm64 and x64)" >&2
    exit 1
    ;;
esac

ASSET="tack-$os-$arch"

if [ "$VERSION" = "latest" ]; then
  if command -v curl >/dev/null 2>&1; then
    TAG="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest" | sed 's#.*/##')"
  elif command -v wget >/dev/null 2>&1; then
    TAG="$(wget -qO- "https://api.github.com/repos/$REPO/releases/latest" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  else
    echo "error: curl or wget is required" >&2
    exit 1
  fi
else
  case "$VERSION" in
    v*) TAG="$VERSION" ;;
    *) TAG="v$VERSION" ;;
  esac
fi

if [ -z "${TAG:-}" ] || [ "$TAG" = "latest" ]; then
  echo "error: could not resolve Tack release tag" >&2
  exit 1
fi

BASE_URL="https://github.com/$REPO/releases/download/$TAG"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

download() {
  url="$1"
  out="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$out"
  else
    wget -qO "$out" "$url"
  fi
}

echo "Downloading Tack $TAG ($ASSET)..."
download "$BASE_URL/SHA256SUMS" "$TMP_DIR/SHA256SUMS"
download "$BASE_URL/$ASSET" "$TMP_DIR/$ASSET"

EXPECTED="$(awk -v asset="$ASSET" '
  {
    name = $2
    sub(/^\*/, "", name)
    sub(/^.*\//, "", name)
    if (name == asset) { print tolower($1); exit }
  }
' "$TMP_DIR/SHA256SUMS")"

if [ -z "$EXPECTED" ]; then
  echo "error: SHA256SUMS does not list $ASSET" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "$TMP_DIR/$ASSET" | awk '{print tolower($1)}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL="$(shasum -a 256 "$TMP_DIR/$ASSET" | awk '{print tolower($1)}')"
else
  echo "error: sha256sum or shasum is required to verify the download" >&2
  exit 1
fi

if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "error: checksum mismatch for $ASSET (expected $EXPECTED, got $ACTUAL)" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
DEST="$INSTALL_DIR/tack"
chmod 0755 "$TMP_DIR/$ASSET"
mv -f "$TMP_DIR/$ASSET" "$DEST"

INSTALLED_VER="$("$DEST" --version 2>/dev/null || true)"
echo "Installed Tack ${INSTALLED_VER:-$TAG} to $DEST"
case ":${PATH:-}:" in
  *":$INSTALL_DIR:"*) ;;
  *) echo "Add $INSTALL_DIR to your PATH: export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
esac
