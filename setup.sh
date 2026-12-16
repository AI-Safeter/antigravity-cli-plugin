#!/usr/bin/env bash
# Development setup for ag-plugin (antigravity-cli Plugin Manager).
#
# Usage: ./setup.sh [--with-tests]
#
#   --with-tests   run the test suite (npm test) after installing dependencies
#   -h, --help     show this help
#
# End users do not need this script: `npx @beidawuli/antigravity-plugin-manager`
# or `npm install -g @beidawuli/antigravity-plugin-manager` is enough.

set -euo pipefail

# Keep in sync with "engines.node" in package.json. The CLI loads ESM-only
# dependencies with require(), which needs Node.js 20.19+, 22.13+ or 23.5+
# (the @inquirer/* packages declare ^22.13.0 / >=23.5.0).
NODE_RANGE_TEXT="20.19+, 22.13+ or 23.5+"

RUN_TESTS=0

usage() {
  cat <<'EOF'
Usage: ./setup.sh [--with-tests]

Install the development dependencies of ag-plugin.

  --with-tests   run the test suite (npm test) after installing dependencies
  -h, --help     show this help
EOF
}

die() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --with-tests) RUN_TESTS=1 ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

echo "Setting up ag-plugin (antigravity-cli Plugin Manager)..."

# --- Prerequisites ----------------------------------------------------------

if ! command -v node >/dev/null 2>&1; then
  die "Node.js is not installed or not on PATH. Install Node.js ${NODE_RANGE_TEXT} from https://nodejs.org/ and re-run."
fi

if ! command -v npm >/dev/null 2>&1; then
  die "npm is not on PATH. It normally ships with Node.js; reinstall Node.js ${NODE_RANGE_TEXT} from https://nodejs.org/."
fi

NODE_VERSION="$(node -p 'process.versions.node')"
NODE_MAJOR="${NODE_VERSION%%.*}"
NODE_REST="${NODE_VERSION#*.}"
NODE_MINOR="${NODE_REST%%.*}"

node_supported() {
  if [ "$NODE_MAJOR" -ge 24 ]; then return 0; fi
  if [ "$NODE_MAJOR" -eq 23 ] && [ "$NODE_MINOR" -ge 5 ]; then return 0; fi
  if [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -ge 13 ]; then return 0; fi
  if [ "$NODE_MAJOR" -eq 20 ] && [ "$NODE_MINOR" -ge 19 ]; then return 0; fi
  return 1
}

if ! node_supported; then
  die "Node.js ${NODE_RANGE_TEXT} is required, found v${NODE_VERSION}. Upgrade Node.js (for example with nvm: nvm install --lts) and re-run."
fi

if ! command -v git >/dev/null 2>&1; then
  die "git is not installed or not on PATH. ag-plugin uses git to clone upstream skill sources. Install it from https://git-scm.com/downloads and re-run."
fi

echo "Found Node.js v${NODE_VERSION}, npm $(npm --version), $(git --version)."

# --- Dependencies -----------------------------------------------------------

if [ -f package-lock.json ]; then
  echo "Installing dependencies (npm ci)..."
  npm ci
else
  echo "Installing dependencies (npm install)..."
  npm install
fi

if [ "$RUN_TESTS" -eq 1 ]; then
  echo "Running tests (npm test)..."
  npm test
fi

# --- Next steps -------------------------------------------------------------

cat <<'EOF'
--------------------------------------------------
Setup complete.

Run from this checkout:
  node src/ag-plugin-v2.js            interactive dashboard
  node src/ag-plugin-v2.js --help     command-line usage

Put `ag-plugin` on your PATH:
  npm link
  (only if that fails with a permissions error: sudo npm link,
   or configure a user-writable npm prefix instead)

Before opening a pull request:
  npm test && npm run validate        (or: npm run ci)
--------------------------------------------------
EOF
