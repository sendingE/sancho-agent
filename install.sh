#!/bin/sh

set -eu

BIN_DIR="${SANCHO_INSTALL_DIR:-$HOME/.local/bin}"
BIN_PATH="$BIN_DIR/sancho"
SANCHO_HOME_DIR="${SANCHO_HOME:-$HOME/.sancho}"
STANDALONE_ROOT="$SANCHO_HOME_DIR/packages/standalone"
RELEASES_DIR="$STANDALONE_ROOT/releases"
CURRENT_LINK="$STANDALONE_ROOT/current"
LOCK_DIR="$STANDALONE_ROOT/install.lock.d"
LOCK_STALE_AFTER_SECS=600
SOURCE_DIR="${SANCHO_SOURCE_DIR:-}"
ARCHIVE_PATH="${SANCHO_ARCHIVE_PATH:-}"
ARCHIVE_URL="${SANCHO_ARCHIVE_URL:-}"
EXPECTED_SHA256="${SANCHO_ARCHIVE_SHA256:-}"
PROFILE_OVERRIDE="${SANCHO_PROFILE:-}"
SKIP_BUILD="${SANCHO_SKIP_BUILD:-false}"
FORCE="${SANCHO_FORCE:-false}"
SCRIPT_DIR=""
tmp_dir=""
lock_acquired=false
path_action="already"
path_profile=""

step() {
  printf '==> %s\n' "$1"
}

warn() {
  printf 'WARNING: %s\n' "$1" >&2
}

fail() {
  printf 'sancho installer: %s\n' "$1" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: install.sh [--source DIR | --archive FILE | --url URL --sha256 HASH]

Without arguments, a local checkout is built and installed.

Options:
  --source DIR    Build and install a Sancho source checkout.
  --archive FILE  Install a compatible Sancho release archive.
  --url URL       Download and install a release archive; requires --sha256.
  --sha256 HASH   Expected SHA-256 for --url or --archive.
  --force         Replace a conflicting command at the configured install path.
  --help, -h      Show this help.

Environment:
  SANCHO_INSTALL_DIR     Command directory (default: ~/.local/bin).
  SANCHO_HOME            Data and standalone package root (default: ~/.sancho).
  SANCHO_PROFILE         Shell profile to update; useful for controlled installs.
  SANCHO_SKIP_BUILD      Set to 1/true/yes when source dist is already built.
  SANCHO_FORCE           Set to 1/true/yes to replace a conflicting command.
EOF
}

is_true() {
  case "$1" in
    1 | true | TRUE | yes | YES) return 0 ;;
    *) return 1 ;;
  esac
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --source | --archive | --url | --sha256)
        [ "$#" -ge 2 ] || fail "$1 requires a value."
        case "$1" in
          --source) SOURCE_DIR="$2" ;;
          --archive) ARCHIVE_PATH="$2" ;;
          --url) ARCHIVE_URL="$2" ;;
          --sha256) EXPECTED_SHA256="$2" ;;
        esac
        shift
        ;;
      --force)
        FORCE=true
        ;;
      --help | -h)
        usage
        exit 0
        ;;
      *) fail "Unknown argument: $1" ;;
    esac
    shift
  done
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required."
}

cleanup() {
  if [ "$lock_acquired" = true ]; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
  fi
  if [ -n "$tmp_dir" ] && [ -d "$tmp_dir" ]; then
    rm -rf "$tmp_dir"
  fi
}

validate_install_paths() {
  case "$BIN_DIR" in
    "" | / | "$HOME") fail "Refusing unsafe SANCHO_INSTALL_DIR: $BIN_DIR" ;;
  esac
  case "$SANCHO_HOME_DIR" in
    "" | / | "$HOME") fail "Refusing unsafe SANCHO_HOME: $SANCHO_HOME_DIR" ;;
  esac
}

check_node() {
  require_command node
  if ! node -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (major < 24) process.exit(1);
  '; then
    fail "Node.js 24 or newer is required; found $(node --version 2>/dev/null || printf unknown)."
  fi
}

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | sed 's/^.*= //'
  else
    fail "sha256sum, shasum, or openssl is required to verify an archive."
  fi
}

verify_archive() {
  archive="$1"
  expected="$2"
  [ -f "$archive" ] || fail "Archive not found: $archive"
  if [ -n "$expected" ]; then
    case "$expected" in
      *[!0-9A-Fa-f]* | "") fail "SHA-256 must contain exactly 64 hexadecimal characters." ;;
    esac
    [ "${#expected}" -eq 64 ] || fail "SHA-256 must contain exactly 64 hexadecimal characters."
    actual="$(file_sha256 "$archive")"
    [ "$(printf '%s' "$actual" | tr 'A-F' 'a-f')" = "$(printf '%s' "$expected" | tr 'A-F' 'a-f')" ] ||
      fail "Archive checksum mismatch. Expected $expected, got $actual."
  fi
}

download_archive() {
  url="$1"
  output="$2"
  [ -n "$EXPECTED_SHA256" ] || fail "Remote installation requires --sha256 or SANCHO_ARCHIVE_SHA256."
  case "$url" in
    https://*) ;;
    *) fail "Remote archive URL must use HTTPS." ;;
  esac
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 10 --max-time 300 "$url" -o "$output"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 300 -O "$output" "$url"
  else
    fail "curl or wget is required for remote installation."
  fi
}

validate_archive_entries() {
  archive="$1"
  if ! tar -tzf "$archive" | awk '
    /^\// { bad = 1 }
    /(^|\/)\.\.($|\/)/ { bad = 1 }
    END { exit bad ? 1 : 0 }
  '; then
    fail "Archive contains an unsafe path."
  fi
}

package_version() {
  manifest="$1"
  node -e '
    const fs = require("node:fs");
    const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (typeof value.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value.version)) process.exit(1);
    process.stdout.write(value.version);
  ' "$manifest" || fail "Invalid package version in $manifest."
}

build_source() {
  source="$1"
  [ -f "$source/package.json" ] || fail "Sancho package.json not found in $source."
  if ! is_true "$SKIP_BUILD"; then
    require_command pnpm
    step "Installing locked build dependencies"
    (cd "$source" && CI=true pnpm install --frozen-lockfile)
    step "Building Sancho"
    (cd "$source" && pnpm build)
  fi
  [ -f "$source/dist/cli.js" ] || fail "Built CLI not found at $source/dist/cli.js."
}

copy_payload() {
  source="$1"
  destination="$2"
  mkdir -p "$destination"
  cp "$source/package.json" "$destination/package.json"
  [ ! -f "$source/README.md" ] || cp "$source/README.md" "$destination/README.md"
  [ ! -f "$source/LICENSE" ] || cp "$source/LICENSE" "$destination/LICENSE"
  cp -R "$source/dist" "$destination/dist"
  # Include native and transitive dependencies without the pnpm store/dev tools.
  if [ -d "$source/node_modules" ]; then
    node "$source/dist/installation/copy-dependencies.js" "$source" "$destination"
  fi
  chmod 755 "$destination/dist/cli.js"
}

extract_payload() {
  archive="$1"
  extraction="$tmp_dir/extracted"
  mkdir -p "$extraction"
  validate_archive_entries "$archive"
  tar -xzf "$archive" -C "$extraction"
  if [ -f "$extraction/sancho/package.json" ]; then
    printf '%s\n' "$extraction/sancho"
  elif [ -f "$extraction/package/package.json" ]; then
    printf '%s\n' "$extraction/package"
  else
    fail "Archive does not contain sancho/package.json."
  fi
}

acquire_lock() {
  mkdir -p "$STANDALONE_ROOT"
  attempts=0
  while ! mkdir "$LOCK_DIR" 2>/dev/null; do
    remove_stale_lock
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 100 ]; then
      fail "Timed out waiting for another Sancho installation to finish."
    fi
    sleep 0.1
  done
  lock_acquired=true
  printf '%s\n' "$$" >"$LOCK_DIR/pid"
  date +%s >"$LOCK_DIR/started_at" 2>/dev/null || true
}

remove_stale_lock() {
  [ -d "$LOCK_DIR" ] || return
  pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  started_at="$(cat "$LOCK_DIR/started_at" 2>/dev/null || true)"
  now="$(date +%s 2>/dev/null || printf 0)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    return
  fi
  case "$started_at:$now" in
    *[!0-9:]*) return ;;
  esac
  [ "$started_at" -gt 0 ] 2>/dev/null || return
  [ "$now" -gt 0 ] 2>/dev/null || return
  if [ $((now - started_at)) -ge "$LOCK_STALE_AFTER_SECS" ]; then
    warn "Removing stale installation lock."
    rm -rf "$LOCK_DIR"
  fi
}

replace_with_symlink() {
  target="$1"
  link_path="$2"
  temporary_link="$3"
  rm -f "$temporary_link"
  ln -s "$target" "$temporary_link"
  if mv -Tf "$temporary_link" "$link_path" 2>/dev/null; then
    return
  fi
  if mv -hf "$temporary_link" "$link_path" 2>/dev/null; then
    return
  fi
  rm -f "$link_path"
  mv -f "$temporary_link" "$link_path"
}

is_managed_command() {
  [ -L "$BIN_PATH" ] || return 1
  target="$(readlink "$BIN_PATH" 2>/dev/null || true)"
  case "$target" in
    "$CURRENT_LINK/dist/cli.js" | "$STANDALONE_ROOT"/*) return 0 ;;
    *) return 1 ;;
  esac
}

install_release() {
  payload="$1"
  version="$2"
  release_dir="$RELEASES_DIR/$version"
  staging="$RELEASES_DIR/.staging.$version.$$"
  backup="$RELEASES_DIR/.backup.$version.$$"

  mkdir -p "$RELEASES_DIR"
  rm -rf "$staging" "$backup"
  copy_payload "$payload" "$staging"
  installed_version="$(node "$staging/dist/cli.js" --version)"
  [ "$installed_version" = "$version" ] ||
    fail "Built CLI reports $installed_version but package.json reports $version."

  if [ -e "$release_dir" ] || [ -L "$release_dir" ]; then
    mv "$release_dir" "$backup"
  fi
  if ! mv "$staging" "$release_dir"; then
    [ ! -e "$backup" ] || mv "$backup" "$release_dir"
    fail "Could not activate Sancho release $version."
  fi
  rm -rf "$backup"

  replace_with_symlink "$release_dir" "$CURRENT_LINK" "$STANDALONE_ROOT/.current.$$"

  mkdir -p "$BIN_DIR"
  if { [ -e "$BIN_PATH" ] || [ -L "$BIN_PATH" ]; } && ! is_managed_command; then
    if ! is_true "$FORCE"; then
      fail "$BIN_PATH already exists and is not managed by this installer. Re-run with --force to replace it."
    fi
    warn "Replacing conflicting command at $BIN_PATH."
  fi
  replace_with_symlink "$CURRENT_LINK/dist/cli.js" "$BIN_PATH" "$BIN_DIR/.sancho.$$"
}

pick_profile() {
  if [ -n "$PROFILE_OVERRIDE" ]; then
    printf '%s\n' "$PROFILE_OVERRIDE"
    return
  fi
  case "$(uname -s):${SHELL:-}" in
    Darwin:*/zsh) printf '%s\n' "$HOME/.zprofile" ;;
    Darwin:*/bash) printf '%s\n' "$HOME/.bash_profile" ;;
    Linux:*/zsh) printf '%s\n' "$HOME/.zshrc" ;;
    Linux:*/bash) printf '%s\n' "$HOME/.bashrc" ;;
    *) printf '%s\n' "$HOME/.profile" ;;
  esac
}

rewrite_path_block() {
  profile="$1"
  begin="# >>> Sancho installer >>>"
  end="# <<< Sancho installer <<<"
  line="export PATH=\"$BIN_DIR:\$PATH\""
  output="$tmp_dir/profile.$$"
  awk -v begin="$begin" -v end="$end" -v line="$line" '
    BEGIN { inside = 0; replaced = 0 }
    $0 == begin {
      if (!replaced) { print begin; print line; print end; replaced = 1 }
      inside = 1
      next
    }
    inside && $0 == end { inside = 0; next }
    !inside { print }
    END { if (inside) exit 1 }
  ' "$profile" >"$output" || fail "Malformed Sancho PATH block in $profile."
  mv "$output" "$profile"
}

add_to_path() {
  case ":$PATH:" in
    *":$BIN_DIR:"*) return ;;
  esac

  path_profile="$(pick_profile)"
  mkdir -p "$(dirname "$path_profile")"
  [ -f "$path_profile" ] || : >"$path_profile"
  if grep -F "# >>> Sancho installer >>>" "$path_profile" >/dev/null 2>&1; then
    rewrite_path_block "$path_profile"
    path_action="updated"
    return
  fi
  {
    printf '\n# >>> Sancho installer >>>\n'
    printf 'export PATH="%s:$PATH"\n' "$BIN_DIR"
    printf '# <<< Sancho installer <<<\n'
  } >>"$path_profile"
  path_action="added"
}

resolve_script_dir() {
  case "$0" in
    */*) SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)" ;;
    *) SCRIPT_DIR="$(pwd)" ;;
  esac
}

parse_args "$@"
validate_install_paths
check_node
require_command tar
require_command mktemp
resolve_script_dir

mode_count=0
[ -z "$SOURCE_DIR" ] || mode_count=$((mode_count + 1))
[ -z "$ARCHIVE_PATH" ] || mode_count=$((mode_count + 1))
[ -z "$ARCHIVE_URL" ] || mode_count=$((mode_count + 1))
[ "$mode_count" -le 1 ] || fail "Choose only one of --source, --archive, or --url."

if [ "$mode_count" -eq 0 ]; then
  SOURCE_DIR="$SCRIPT_DIR"
fi

tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/sancho-install.XXXXXX")"
trap cleanup EXIT INT TERM

payload=""
if [ -n "$ARCHIVE_URL" ]; then
  ARCHIVE_PATH="$tmp_dir/sancho-release.tar.gz"
  step "Downloading Sancho release"
  download_archive "$ARCHIVE_URL" "$ARCHIVE_PATH"
  verify_archive "$ARCHIVE_PATH" "$EXPECTED_SHA256"
  payload="$(extract_payload "$ARCHIVE_PATH")"
elif [ -n "$ARCHIVE_PATH" ]; then
  verify_archive "$ARCHIVE_PATH" "$EXPECTED_SHA256"
  payload="$(extract_payload "$ARCHIVE_PATH")"
else
  SOURCE_DIR="$(CDPATH= cd -- "$SOURCE_DIR" && pwd)"
  build_source "$SOURCE_DIR"
  payload="$SOURCE_DIR"
fi

version="$(package_version "$payload/package.json")"
step "Installing Sancho $version"
acquire_lock
install_release "$payload" "$version"
add_to_path

"$BIN_PATH" --version >/dev/null
lock_acquired=false
rm -rf "$LOCK_DIR"

printf '\nSancho %s installed successfully.\n' "$version"
if [ "$path_action" = "already" ]; then
  printf 'Run: sancho\n'
else
  printf 'PATH was added to %s.\n' "$path_profile"
  printf 'Current terminal: export PATH="%s:$PATH" && sancho\n' "$BIN_DIR"
  printf 'Future terminals: open a new terminal and run: sancho\n'
fi
