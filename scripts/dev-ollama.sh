#!/usr/bin/env bash
# The development Ollama: a private instance for this checkout.
#
#   scripts/dev-ollama.sh install   download the pinned Ollama into .tools/ollama (Linux)
#   scripts/dev-ollama.sh serve     run it on $OLLAMA_HOST (127.0.0.1:11435), in the foreground
#
# Models live in .data/models ($OLLAMA_MODELS). Pull them with `ollama pull`
# (after `. scripts/dev-env.sh`, the CLI talks to this instance).
#
# `serve` keeps Ollama's own files inside the checkout too: Ollama creates an
# identity key in $HOME/.ollama on first start, so HOME points at
# .data/ollama-home for the server process only. Ollama's cloud features are
# off (OLLAMA_NO_CLOUD=1), and CUDA's kernel cache goes to .cache/nv.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=dev-env.sh
. "$ROOT/scripts/dev-env.sh"

OLLAMA_VERSION="v0.40.25"   # MIT; https://github.com/ollama/ollama/releases
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

install() {
  local asset sha
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) asset=ollama-linux-amd64.tar.zst
      sha=48dae470e2cf4a5d42d36dcf8a9364facef4bd277bf2a7a5e7518a9991d4ef99 ;;
    Linux-aarch64|Linux-arm64) asset=ollama-linux-arm64.tar.zst
      sha=cdc2e8b70f6550fc42979eafc2dc1b8d1d2ed9343f430660696bb0a81027c373 ;;
    Darwin-*) die "on macOS, install Ollama from https://ollama.com/download and run: OLLAMA_HOST=$OLLAMA_HOST ollama serve" ;;
    *) die "unsupported host $(uname -s)-$(uname -m)" ;;
  esac
  if [ -f "$ROOT/.tools/ollama/.ael-pin" ] && [ "$(cat "$ROOT/.tools/ollama/.ael-pin")" = "$OLLAMA_VERSION $sha" ]; then
    echo "ollama $OLLAMA_VERSION already installed"; return
  fi
  echo "downloading Ollama $OLLAMA_VERSION ($asset, about 1.8 GB; about 2.6 GB unpacked)"
  mkdir -p "$ROOT/.cache/downloads"
  local d; d="$(mktemp -d "$ROOT/.cache/downloads/ollama.XXXXXX")"
  curl -fL --retry 3 --proto '=https' --tlsv1.2 -A 'ael-bootstrap' -o "$d/$asset" \
    "https://github.com/ollama/ollama/releases/download/$OLLAMA_VERSION/$asset"
  local got
  if command -v sha256sum >/dev/null; then got="$(sha256sum "$d/$asset" | awk '{print $1}')"
  else got="$(shasum -a 256 "$d/$asset" | awk '{print $1}')"; fi
  [ "$got" = "$sha" ] || { rm -rf "$d"; die "checksum mismatch for $asset: got $got"; }
  mkdir "$d/stage"
  if command -v zstd >/dev/null; then
    zstd -dc "$d/$asset" | tar -xf - -C "$d/stage"
  else  # no zstd on the host: decompress with the zstandard package, through uv
    uv run --quiet --no-project --with zstandard python -I -c \
      'import sys, zstandard; zstandard.ZstdDecompressor().copy_stream(open(sys.argv[1], "rb"), sys.stdout.buffer)' \
      "$d/$asset" | tar -xf - -C "$d/stage"
  fi
  rm -rf "$ROOT/.tools/ollama"
  mv "$d/stage" "$ROOT/.tools/ollama"
  echo "$OLLAMA_VERSION $sha" > "$ROOT/.tools/ollama/.ael-pin"
  rm -rf "$d"
  echo "installed: $("$ROOT/.tools/ollama/bin/ollama" --version 2>/dev/null | tail -1)"
}

serve() {
  command -v ollama >/dev/null || die "no ollama on PATH: run scripts/dev-ollama.sh install first"
  mkdir -p "$OLLAMA_MODELS" "$AEL_DATA_DIR/ollama-home" "$AEL_DATA_DIR/logs"
  echo "dev Ollama on $OLLAMA_HOST, models in $OLLAMA_MODELS, log in .data/logs/ollama-dev.log"
  exec env HOME="$AEL_DATA_DIR/ollama-home" OLLAMA_NO_CLOUD=1 \
    ollama serve >> "$AEL_DATA_DIR/logs/ollama-dev.log" 2>&1
}

case "${1:-}" in
  install) install ;;
  serve) serve ;;
  *) sed -n '2,13p' "$0"; exit 2 ;;
esac
