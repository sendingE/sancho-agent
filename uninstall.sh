#!/bin/sh

set -eu

BIN_DIR="${SANCHO_INSTALL_DIR:-$HOME/.local/bin}"
BIN_PATH="$BIN_DIR/sancho"
SANCHO_HOME_DIR="${SANCHO_HOME:-$HOME/.sancho}"
STANDALONE_ROOT="$SANCHO_HOME_DIR/packages/standalone"
PROFILE_OVERRIDE="${SANCHO_PROFILE:-}"
PURGE=false

fail() {
  printf 'sancho uninstaller: %s\n' "$1" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: uninstall.sh [--purge]

Removes the managed Sancho command and standalone packages.
Credentials and session history are preserved unless --purge is supplied.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --purge) PURGE=true ;;
    --help | -h) usage; exit 0 ;;
    *) fail "Unknown argument: $1" ;;
  esac
  shift
done

case "$SANCHO_HOME_DIR" in
  "" | / | "$HOME") fail "Refusing unsafe SANCHO_HOME: $SANCHO_HOME_DIR" ;;
esac

is_managed_command() {
  [ -L "$BIN_PATH" ] || return 1
  target="$(readlink "$BIN_PATH" 2>/dev/null || true)"
  case "$target" in
    "$STANDALONE_ROOT/current/dist/cli.js" | "$STANDALONE_ROOT"/*) return 0 ;;
    *) return 1 ;;
  esac
}

remove_path_block() {
  profile="$1"
  [ -f "$profile" ] || return
  grep -F "# >>> Sancho installer >>>" "$profile" >/dev/null 2>&1 || return
  temporary="${profile}.sancho.$$"
  awk '
    $0 == "# >>> Sancho installer >>>" { inside = 1; next }
    inside && $0 == "# <<< Sancho installer <<<" { inside = 0; next }
    !inside { print }
    END { if (inside) exit 1 }
  ' "$profile" >"$temporary" || {
    rm -f "$temporary"
    fail "Malformed Sancho PATH block in $profile."
  }
  mv "$temporary" "$profile"
}

if is_managed_command; then
  rm -f "$BIN_PATH"
elif [ -e "$BIN_PATH" ] || [ -L "$BIN_PATH" ]; then
  printf 'WARNING: preserving unmanaged command at %s\n' "$BIN_PATH" >&2
fi

rm -rf "$STANDALONE_ROOT"

if [ -n "$PROFILE_OVERRIDE" ]; then
  remove_path_block "$PROFILE_OVERRIDE"
else
  for profile in "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.bash_profile" "$HOME/.bashrc" "$HOME/.profile"; do
    remove_path_block "$profile"
  done
fi

if [ "$PURGE" = true ]; then
  rm -rf "$SANCHO_HOME_DIR"
  printf 'Sancho, credentials, and session history were removed.\n'
else
  printf 'Sancho was removed. Credentials and session history remain in %s.\n' "$SANCHO_HOME_DIR"
fi
