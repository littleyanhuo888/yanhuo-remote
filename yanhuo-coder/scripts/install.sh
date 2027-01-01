#!/usr/bin/env sh
set -eu

BIN_DIR="${HOME}/.yanhuo-coder/bin"
SOURCE=""
NO_PATH=0
DRY_RUN=0
UNINSTALL=0
JSON_OUT=0

MARKER_START="# >>> yanhuo-coder >>>"
MARKER_END="# <<< yanhuo-coder <<<"

usage() {
  cat <<'EOF'
Usage: scripts/install.sh [options]

Options:
  --bin-dir <dir>   Target installation directory (default: ~/.yanhuo-coder/bin)
  --source <file>   Path to compiled yanhuo binary
  --no-path         Do not modify shell profile PATH
  --dry-run         Show actions without modifying files
  --uninstall       Remove installed binary and PATH block
  --json            Emit JSON output
  -h, --help        Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --bin-dir)
      shift
      [ "$#" -gt 0 ] || { echo "error: --bin-dir requires a value" >&2; exit 2; }
      BIN_DIR="$1"
      ;;
    --bin-dir=*)
      BIN_DIR="${1#--bin-dir=}"
      ;;
    --source)
      shift
      [ "$#" -gt 0 ] || { echo "error: --source requires a value" >&2; exit 2; }
      SOURCE="$1"
      ;;
    --source=*)
      SOURCE="${1#--source=}"
      ;;
    --no-path) NO_PATH=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --json) JSON_OUT=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

detect_target() {
  os_name="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch_name="$(uname -m | tr '[:upper:]' '[:lower:]')"
  case "$os_name" in
    darwin) os_part="darwin" ;;
    linux) os_part="linux" ;;
    *) echo "error: unsupported OS for install.sh: $os_name" >&2; exit 1 ;;
  esac
  case "$arch_name" in
    arm64|aarch64) arch_part="arm64" ;;
    x86_64|amd64) arch_part="x64" ;;
    *) echo "error: unsupported architecture for install.sh: $arch_name" >&2; exit 1 ;;
  esac
  printf '%s-%s' "$os_part" "$arch_part"
}

detect_profile() {
  case "${SHELL:-}" in
    */zsh|zsh) printf '%s/.zshrc' "$HOME" ;;
    */bash|bash) printf '%s/.bashrc' "$HOME" ;;
    *) printf '%s/.profile' "$HOME" ;;
  esac
}

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

escape_sh_dq() {
  printf '%s' "$1" | sed 's/[\\"`$]/\\&/g'
}

normalize_abs_dir() {
  raw="$1"
  case "$raw" in
    /*) abs="$raw" ;;
    [A-Za-z]:/*|[A-Za-z]:\\*) abs="$raw" ;;
    *) abs="$(pwd)/$raw" ;;
  esac
  if [ -d "$abs" ]; then
    (CDPATH= cd -- "$abs" && pwd)
    return 0
  fi
  parent="$(dirname -- "$abs")"
  base="$(basename -- "$abs")"
  if [ -d "$parent" ]; then
    norm_parent="$(CDPATH= cd -- "$parent" && pwd)"
    printf '%s/%s' "${norm_parent%/}" "$base"
    return 0
  fi
  printf '%s' "${abs%/}"
}

PROFILE_CHANGED=0

update_profile() {
  profile="$1"
  action="$2"
  PROFILE_CHANGED=0
  if [ "$action" = "remove" ] && [ ! -f "$profile" ]; then
    return 0
  fi
  tmp_file="${profile}.yanhuo.$$"
  if [ -f "$profile" ]; then
    awk -v s="$MARKER_START" -v e="$MARKER_END" '
      $0 == s { skip = 1; next }
      $0 == e { skip = 0; next }
      !skip { print }
    ' "$profile" > "$tmp_file"
  else
    : > "$tmp_file"
  fi

  if [ "$action" = "add" ]; then
    escaped_bin="$(escape_sh_dq "$BIN_DIR")"
    if [ -s "$tmp_file" ]; then
      printf '\n' >> "$tmp_file"
    fi
    cat >> "$tmp_file" <<EOF
$MARKER_START
case ":\${PATH}:" in *:"${escaped_bin}":*) ;; *) export PATH="${escaped_bin}:\${PATH}" ;; esac
$MARKER_END
EOF
  fi

  if [ ! -f "$profile" ] || ! cmp -s "$profile" "$tmp_file"; then
    PROFILE_CHANGED=1
    mkdir -p "$(dirname -- "$profile")"
    mv "$tmp_file" "$profile"
  else
    rm -f "$tmp_file"
  fi
  return 0
}

BIN_DIR="$(normalize_abs_dir "$BIN_DIR")"
DEST="${BIN_DIR}/yanhuo"
PROFILE="$(detect_profile)"

emit_result() {
  action="$1"
  flag_name="$2"
  flag_val="$3"
  path_updated="$4"
  path_detail="$5"
  if [ "$JSON_OUT" -eq 1 ]; then
    source_field=""
    if [ "$action" = "install" ]; then
      source_field="$(printf '"source":"%s",' "$(json_escape "$SOURCE")")"
    fi
    printf '{"action":"%s","ok":true,"dryRun":%s,%s"binDir":"%s","destination":"%s","%s":%s,"pathUpdated":%s,"pathSkipped":%s,"pathDetail":"%s","profile":"%s"}\n' \
      "$action" \
      "$([ "$DRY_RUN" -eq 1 ] && printf true || printf false)" \
      "$source_field" \
      "$(json_escape "$BIN_DIR")" \
      "$(json_escape "$DEST")" \
      "$flag_name" "$flag_val" \
      "$path_updated" \
      "$([ "$NO_PATH" -eq 1 ] && printf true || printf false)" \
      "$(json_escape "$path_detail")" \
      "$(json_escape "$PROFILE")"
  else
    if [ "$action" = "uninstall" ]; then
      if [ "$DRY_RUN" -eq 1 ]; then
        echo "[dry-run] Would remove $DEST"
      elif [ "$flag_val" = "true" ]; then
        echo "Removed $DEST"
      else
        echo "No installed binary found at $DEST"
      fi
    else
      if [ "$DRY_RUN" -eq 1 ]; then
        echo "[dry-run] Would install $SOURCE -> $DEST"
      elif [ "$flag_val" = "true" ]; then
        echo "Installed $SOURCE -> $DEST"
      else
        echo "Binary already installed at $DEST"
      fi
    fi
    echo "PATH: $path_detail"
    if [ "$DRY_RUN" -eq 0 ] && [ "$NO_PATH" -eq 0 ] && [ "$path_updated" = "true" ]; then
      echo "Reload your shell profile (e.g. source \"$PROFILE\") or open a new terminal."
    fi
  fi
}

if [ "$UNINSTALL" -eq 1 ]; then
  exists="false"
  [ -f "$DEST" ] && exists="true"
  if [ "$DRY_RUN" -eq 1 ]; then
    detail="would remove yanhuo-coder block from $PROFILE if present"
    [ "$NO_PATH" -eq 1 ] && detail="PATH cleanup skipped (--no-path)"
    emit_result "uninstall" "removed" "$exists" "false" "$detail"
    exit 0
  fi
  path_updated="false"
  detail="PATH cleanup skipped (--no-path)"
  if [ "$NO_PATH" -eq 0 ]; then
    update_profile "$PROFILE" "remove"
    if [ "$PROFILE_CHANGED" -eq 1 ]; then
      path_updated="true"
      detail="removed yanhuo-coder PATH block from $PROFILE"
    else
      detail="$PROFILE had no yanhuo-coder PATH block"
    fi
  fi
  removed="false"
  if [ -f "$DEST" ]; then
    rm -f "$DEST"
    removed="true"
  fi
  emit_result "uninstall" "removed" "$removed" "$path_updated" "$detail"
  exit 0
fi

if [ -z "$SOURCE" ]; then
  SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
  REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
  TARGET="$(detect_target)"
  SOURCE="${REPO_ROOT}/dist/${TARGET}/yanhuo"
fi

[ -f "$SOURCE" ] || { echo "error: compiled binary not found at $SOURCE; run 'bun run build' first or pass --source" >&2; exit 1; }

same_file=0
if [ -e "$DEST" ] && [ "$SOURCE" -ef "$DEST" ] 2>/dev/null; then
  same_file=1
fi

if [ "$DRY_RUN" -eq 1 ]; then
  copied="true"
  [ "$same_file" -eq 1 ] && copied="false"
  detail="would ensure $BIN_DIR is exported in $PROFILE"
  [ "$NO_PATH" -eq 1 ] && detail="PATH registration skipped (--no-path)"
  emit_result "install" "copied" "$copied" "false" "$detail"
  exit 0
fi

copied="false"
if [ "$same_file" -eq 0 ]; then
  mkdir -p "$BIN_DIR"
  tmp_bin="${BIN_DIR}/.yanhuo-install.$$"
  cp "$SOURCE" "$tmp_bin"
  chmod 0755 "$tmp_bin"
  mv -f "$tmp_bin" "$DEST"
  copied="true"
fi

path_updated="false"
detail="PATH registration skipped (--no-path)"
if [ "$NO_PATH" -eq 0 ]; then
  update_profile "$PROFILE" "add"
  if [ "$PROFILE_CHANGED" -eq 1 ]; then
    path_updated="true"
    detail="updated $PROFILE to include $BIN_DIR"
  else
    detail="$PROFILE already includes $BIN_DIR"
  fi
fi
emit_result "install" "copied" "$copied" "$path_updated" "$detail"
