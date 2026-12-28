#!/usr/bin/env bash
# Set up the AEL development environment inside this checkout.
#
#   scripts/bootstrap-dev.sh            install or update everything below
#   scripts/bootstrap-dev.sh --no-venv  skip the engine virtualenv
#   scripts/bootstrap-dev.sh --force    reinstall tools even if the version matches
#
# Installs into .tools/ (never system-wide, never with sudo):
#   - Node.js LTS (official tarball)
#   - uv (Astral release)
#   - ripgrep (BurntSushi release)
#   - corepack, then pnpm through corepack
# and creates .venv/ (Python 3.12) with the engine installed in editable mode.
#
# Every download is checked against a SHA-256 or SHA-512 pinned in this file,
# not against a checksum file fetched next to it. To update a tool, change its
# version and all of its hashes together, from the vendor's published checksums.
# Supported hosts: Linux x86_64 and aarch64, macOS arm64 and x86_64.
# On Windows, use WSL2.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=dev-env.sh
. "$ROOT/scripts/dev-env.sh"

NODE_VERSION="26.15.1"      # Active LTS "Lithium" (nodejs.org/dist/index.json)
UV_VERSION="0.14.0"
RG_VERSION="16.0.0"
COREPACK_VERSION="0.37.0"
COREPACK_SHA512="514c0655b4f1ef3deda2b51d2625ee957ca16d4e53d4a0a95da984e6897408ea0ed7bf9bae97f6ea3cb97a166f1b42e8e2d8f6291235fdcee8424858196ad38b"
PNPM_VERSION="12.30.1"
PNPM_SHA512="d097715d3b7b03933428fe0674dbcebd8feba73d08a05d9e0280138846b4aefecf56d8bf809fca0cd7e7362f28e16cb5fdd5fcd9effd5b44269da9895d4ac7a9"
PYTHON_VERSION="3.12"

WITH_VENV=1
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --no-venv) WITH_VENV=0 ;;
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    PLATFORM=linux-x64
    NODE_SHA256=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae
    UV_TRIPLE=x86_64-unknown-linux-gnu
    UV_SHA256=5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9
    RG_TRIPLE=x86_64-unknown-linux-musl
    RG_SHA256=54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0 ;;
  Linux-aarch64|Linux-arm64)
    PLATFORM=linux-arm64
    NODE_SHA256=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420
    UV_TRIPLE=aarch64-unknown-linux-gnu
    UV_SHA256=8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef
    RG_TRIPLE=aarch64-unknown-linux-gnu
    RG_SHA256=0b0bddcfaf42be1f3c56bf929d70defd1a2d96f2577aecbd7029a3734ddb4740 ;;
  Darwin-arm64)
    PLATFORM=darwin-arm64
    NODE_SHA256=6c0bb15defe2f5ce840456c1fbb47a9e53a5783ae6a6da0014b73bb81f0d2d20
    UV_TRIPLE=aarch64-apple-darwin
    UV_SHA256=9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1
    RG_TRIPLE=aarch64-apple-darwin
    RG_SHA256=5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1 ;;
  Darwin-x86_64)
    PLATFORM=darwin-x64
    NODE_SHA256=ebe87985d5839d0a8e44eadaab59b7beb8c06e5f76edd492c3f00c4859311fc9
    UV_TRIPLE=x86_64-apple-darwin
    UV_SHA256=07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45
    RG_TRIPLE=x86_64-apple-darwin
    RG_SHA256=aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa ;;
  *) die "unsupported host $(uname -s)-$(uname -m). On Windows, run this inside WSL2." ;;
esac

command -v curl >/dev/null || die "curl is required"
command -v tar >/dev/null || die "tar is required"

hash_file() {  # hash_file <256|512> <file>
  if command -v "sha$1sum" >/dev/null; then "sha$1sum" "$2" | awk '{print $1}'
  else shasum -a "$1" "$2" | awk '{print $1}'; fi
}

TOOLS="$ROOT/.tools"
DOWNLOADS="$ROOT/.cache/downloads"
mkdir -p "$TOOLS" "$DOWNLOADS"

# fetch <url> <algo 256|512> <expected hex>: downloads into a new, empty
# directory and prints the file's path once the hash matches.
fetch() {
  local url="$1" algo="$2" expected="$3" dir file got
  dir="$(mktemp -d "$DOWNLOADS/dl.XXXXXX")"
  file="$dir/$(basename "$url")"
  curl -fL --retry 3 --proto '=https' --tlsv1.2 -A 'ael-bootstrap' -o "$file" "$url" >&2
  got="$(hash_file "$algo" "$file")"
  if [ "$got" != "$expected" ]; then
    rm -rf "$dir"
    die "checksum mismatch for $url
  expected sha$algo $expected
  got      sha$algo $got"
  fi
  printf '%s\n' "$file"
}

# have <tool dir> <binary> <version string> <sha256>: true if the tool is
# already installed at this pin. The stamp file records the pin, so a binary
# that cannot start (missing system library) is not downloaded again; an
# unstamped binary that reports the right version is adopted.
have() {
  [ "$FORCE" = 0 ] || return 1
  local stamp="$1/.ael-pin" pin="$3 $4"
  [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$pin" ] && return 0
  [ -x "$1/$2" ] || return 1
  case "$("$1/$2" --version 2>/dev/null)" in
    *"$3"*) printf '%s\n' "$pin" > "$stamp"; return 0 ;;
    *) return 1 ;;
  esac
}
stamp() { printf '%s %s\n' "$2" "$3" > "$1/.ael-pin"; }

# install_dir <staging dir> <target>: swap a fully unpacked tool into place.
install_dir() {
  rm -rf "$2.old"
  [ -e "$2" ] && mv "$2" "$2.old"
  mv "$1" "$2"
  rm -rf "$2.old"
}

install_node() {
  if have "$TOOLS/node" bin/node "v$NODE_VERSION" "$NODE_SHA256"; then say "node v$NODE_VERSION already installed"; return; fi
  say "installing Node.js v$NODE_VERSION ($PLATFORM)"
  local f; f="$(fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-$PLATFORM.tar.xz" 256 "$NODE_SHA256")"
  tar -xJf "$f" -C "$(dirname "$f")"
  install_dir "$(dirname "$f")/node-v$NODE_VERSION-$PLATFORM" "$TOOLS/node"
  stamp "$TOOLS/node" "v$NODE_VERSION" "$NODE_SHA256"
  rm -rf "$(dirname "$f")"
}

# node_runs: true if the installed node starts. If it does not, explain which
# system libraries are missing. This script never installs system packages.
NODE_PROBLEM=""
node_runs() {
  "$TOOLS/node/bin/node" --version >/dev/null 2>&1 && return 0
  local missing=""
  if command -v ldd >/dev/null; then
    missing="$(ldd "$TOOLS/node/bin/node" 2>/dev/null | awk '/not found/ {print $1}' | tr '\n' ' ')"
  fi
  NODE_PROBLEM="Node.js v$NODE_VERSION is installed in .tools/node but does not start."
  if [ -n "$missing" ]; then
    NODE_PROBLEM="$NODE_PROBLEM
  Missing system libraries: $missing"
    case "$missing" in
      *libatomic.so.1*) NODE_PROBLEM="$NODE_PROBLEM
  On Debian or Ubuntu, install them yourself with: sudo apt-get install libatomic1
  (Fedora: sudo dnf install libatomic). Then run this script again." ;;
    esac
  fi
  return 1
}

install_uv() {
  if have "$TOOLS/uv" bin/uv "uv $UV_VERSION" "$UV_SHA256"; then say "uv $UV_VERSION already installed"; return; fi
  say "installing uv $UV_VERSION ($UV_TRIPLE)"
  local f d; f="$(fetch "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$UV_TRIPLE.tar.gz" 256 "$UV_SHA256")"
  d="$(dirname "$f")"
  tar -xzf "$f" -C "$d"
  mkdir -p "$d/stage/bin"
  install -m 0755 "$d/uv-$UV_TRIPLE/uv" "$d/uv-$UV_TRIPLE/uvx" "$d/stage/bin/"
  install_dir "$d/stage" "$TOOLS/uv"
  stamp "$TOOLS/uv" "uv $UV_VERSION" "$UV_SHA256"
  rm -rf "$d"
}

install_rg() {
  if have "$TOOLS/ripgrep" bin/rg "ripgrep $RG_VERSION" "$RG_SHA256"; then say "ripgrep $RG_VERSION already installed"; return; fi
  say "installing ripgrep $RG_VERSION ($RG_TRIPLE)"
  local f d; f="$(fetch "https://github.com/BurntSushi/ripgrep/releases/download/$RG_VERSION/ripgrep-$RG_VERSION-$RG_TRIPLE.tar.gz" 256 "$RG_SHA256")"
  d="$(dirname "$f")"
  tar -xzf "$f" -C "$d"
  mkdir -p "$d/stage/bin"
  install -m 0755 "$d/ripgrep-$RG_VERSION-$RG_TRIPLE/rg" "$d/stage/bin/"
  install_dir "$d/stage" "$TOOLS/ripgrep"
  stamp "$TOOLS/ripgrep" "ripgrep $RG_VERSION" "$RG_SHA256"
  rm -rf "$d"
}

install_pnpm() {
  local bin="$TOOLS/node/bin"
  # Node 25+ no longer bundles corepack, so install the pinned one into the
  # Node prefix in .tools from its verified npm tarball.
  if [ "$FORCE" = 1 ] || [ "$("$bin/corepack" --version 2>/dev/null)" != "$COREPACK_VERSION" ]; then
    say "installing corepack $COREPACK_VERSION"
    local f; f="$(fetch "https://registry.npmjs.org/corepack/-/corepack-$COREPACK_VERSION.tgz" 512 "$COREPACK_SHA512")"
    "$bin/npm" install --global --prefix "$TOOLS/node" --no-audit --no-fund --loglevel=error "$f" >/dev/null
    rm -rf "$(dirname "$f")"
  fi
  say "enabling pnpm $PNPM_VERSION through corepack"
  "$bin/corepack" enable --install-directory "$bin" pnpm
  # The +sha512 suffix makes corepack verify the pnpm tarball it downloads.
  "$bin/corepack" install --global "pnpm@$PNPM_VERSION+sha512.$PNPM_SHA512" >/dev/null
}

make_venv() {
  say "creating .venv (Python $PYTHON_VERSION) with the engine installed"
  # uv uses a matching system Python if there is one; otherwise it downloads a
  # standalone build into .tools/python (UV_PYTHON_INSTALL_DIR in dev-env.sh).
  if [ ! -x "$ROOT/.venv/bin/python" ] || ! "$ROOT/.venv/bin/python" -c "import sys; sys.exit(sys.version_info[:2] != (3, 12))"; then
    uv venv --quiet --python "$PYTHON_VERSION" "$ROOT/.venv"
  fi
  uv pip install --quiet --python "$ROOT/.venv/bin/python" -e "$ROOT/engine[test,pdf,postgres,serve,anthropic,code,documents]"
}

install_node
install_uv
install_rg
. "$ROOT/scripts/dev-env.sh"  # again, so the new .tools/*/bin are on PATH
hash -r
if node_runs; then
  install_pnpm
else
  printf 'warning: %s\n  Skipping corepack and pnpm.\n' "$NODE_PROBLEM" >&2
fi
[ "$WITH_VENV" = 1 ] && make_venv

say "done. Tools in .tools/:"
if [ -z "$NODE_PROBLEM" ]; then
  printf '  %-9s %s\n' \
    node "$("$TOOLS/node/bin/node" --version)" \
    pnpm "$("$TOOLS/node/bin/pnpm" --version)" \
    corepack "$("$TOOLS/node/bin/corepack" --version)"
else
  printf '  %-9s %s\n' node "v$NODE_VERSION (does not start, see below)"
fi
printf '  %-9s %s\n' \
  uv "$("$TOOLS/uv/bin/uv" --version | awk '{print $2}')" \
  rg "$("$TOOLS/ripgrep/bin/rg" --version | awk 'NR==1 {print $2}')"
if [ "$WITH_VENV" = 1 ]; then
  printf '  %-9s %s\n' python "$("$ROOT/.venv/bin/python" --version | awk '{print $2}') (.venv)"
fi
echo
echo "Next: source the environment in each shell, then run the engine tests:"
echo "  . scripts/dev-env.sh"
echo "  cd engine && python -m pytest -q"
if [ -n "$NODE_PROBLEM" ]; then
  printf '\nerror: %s\n' "$NODE_PROBLEM" >&2
  exit 1
fi
