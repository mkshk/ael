# shellcheck shell=bash
# AEL development environment. Source it, don't run it:
#
#     . scripts/dev-env.sh
#
# It keeps every tool, cache and data file of this project inside the checkout
# (docs/plan/DESKTOP_PLAN.md, section 5.5): toolchains in .tools/, the engine
# virtualenv in .venv/, caches in .cache/, dev app data and model weights in
# .data/. Sourcing it again is harmless. Works in bash and zsh.

if [ -n "${BASH_SOURCE:-}" ]; then
  _ael_src="${BASH_SOURCE[0]}"
elif [ -n "${ZSH_VERSION:-}" ]; then
  eval '_ael_src="${(%):-%x}"'
else
  _ael_src="scripts/dev-env.sh"  # other shells: source it from the repo root
fi
AEL_ROOT="$(cd "$(dirname "$_ael_src")/.." && pwd)"
export AEL_ROOT
unset _ael_src

# Prepend a directory to PATH once, only if it exists.
_ael_path_prepend() {
  [ -d "$1" ] || return 0
  case ":$PATH:" in
    *":$1:"*) ;;
    *) PATH="$1:$PATH" ;;
  esac
}

# Toolchains first (node, uv, ripgrep, ollama, ...), then the engine venv.
# The venv is added after .tools so it ends up in front of them.
for _ael_bin in "$AEL_ROOT"/.tools/*/bin; do
  _ael_path_prepend "$_ael_bin"
done
unset _ael_bin
if [ -d "$AEL_ROOT/.venv/bin" ]; then
  _ael_path_prepend "$AEL_ROOT/.venv/bin"
  export VIRTUAL_ENV="$AEL_ROOT/.venv"
fi
unset -f _ael_path_prepend
export PATH

# Dev app data root. The desktop app's data layout (plan section 5.3) lives here.
export AEL_DATA_DIR="$AEL_ROOT/.data"

# Dev Ollama: our own instance on a private port, models stored in the checkout
# (start it with scripts/dev-ollama.sh serve). Its cloud features stay off.
export OLLAMA_MODELS="$AEL_ROOT/.data/models"
export OLLAMA_HOST="127.0.0.1:11435"
export OLLAMA_NO_CLOUD=1

# CUDA's kernel cache (filled on a model's first run) stays in the checkout.
export CUDA_CACHE_PATH="$AEL_ROOT/.cache/nv"

# Python tooling
export UV_CACHE_DIR="$AEL_ROOT/.cache/uv"
export UV_PYTHON_INSTALL_DIR="$AEL_ROOT/.tools/python"
export PIP_CACHE_DIR="$AEL_ROOT/.cache/pip"

# JavaScript tooling
export npm_config_cache="$AEL_ROOT/.cache/npm"
# pnpm reads its own pnpm_config_* variables; it would otherwise use ~/.local/share/pnpm,
# ~/.cache/pnpm and ~/.local/state/pnpm.
export pnpm_config_store_dir="$AEL_ROOT/.cache/pnpm-store"
export pnpm_config_cache_dir="$AEL_ROOT/.cache/pnpm"
export pnpm_config_state_dir="$AEL_ROOT/.cache/pnpm-state"
export COREPACK_HOME="$AEL_ROOT/.cache/corepack"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
export ELECTRON_CACHE="$AEL_ROOT/.cache/electron"
export electron_config_cache="$AEL_ROOT/.cache/electron"
export ELECTRON_BUILDER_CACHE="$AEL_ROOT/.cache/electron-builder"
export PLAYWRIGHT_BROWSERS_PATH="$AEL_ROOT/.cache/playwright"
# The app's end-to-end tests drive Electron itself; Playwright needs no browser download.
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
# Next.js (web/) reports anonymous build telemetry unless this is set. AEL ships no telemetry.
export NEXT_TELEMETRY_DISABLED=1

# Hugging Face downloads (modules, later milestones)
export HF_HOME="$AEL_ROOT/.data/hf"
