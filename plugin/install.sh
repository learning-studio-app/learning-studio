#!/usr/bin/env bash
#
# Installs the Learning Studio plugin into the plugin folder of a compatible
# agent host (for example the Antigravity app).
#
# Installs course-free by default (pass --include-bundled-course only for an
# offline demo; when present, labs are read from ../labs/lecture_NN in a source
# checkout or ./labs/lecture_NN in an unpacked bundle). It copies files only:
# no network access, no package installs, and it never touches the plugin's
# private data (your progress, gaps and learner repository live in the host's
# plugin data directory, not in the install directory).
#
#   bash install.sh [--dest DIR] [--include-bundled-course] [--lab-dir DIR] [--no-lab] [--dry-run]
#   bash install.sh --uninstall [--dest DIR]

set -euo pipefail

readonly PLUGIN_NAME="learning-studio"
readonly SIDECAR_REL="sidecars/learning_studio"
readonly BUNDLED_SERIES_ID="llm-research-engineer-2027"
# Written into every install; --uninstall and reinstall only ever remove a
# directory that carries it (or that has the shape of an older install).
readonly INSTALL_MARKER=".learning-studio-installed"

# A lab ships as a fixed allowlist of files; anything else in a lab directory
# (build metadata, internal notes) is never copied.
readonly LAB_FILES="README.md exercises.py lab_test.py requirements.txt solutions.py"
copy_lab() {
  # copy_lab <source lab dir> <destination lab dir>
  mkdir -p "$2"
  local f
  for f in $LAB_FILES; do
    if [ -f "$1/$f" ] && [ ! -L "$1/$f" ]; then cp "$1/$f" "$2/$f"; fi
  done
}
# copy_course_curriculum <course_src> <dest_curriculum_dir>: copies course
# content without media/ or labs/, which sit beside curriculum/ in an install.
copy_course_curriculum() {
  mkdir -p "$2"
  local item name
  for item in "$1"/*; do
    [ -e "$item" ] || continue
    name="$(basename "$item")"
    case "$name" in
      media|labs|.git) continue ;;
    esac
    cp -R "$item" "$2/$name"
  done
}
# lab_names <labs dir>: the lecture_NN lab folders it holds, sorted, one per line.
lab_names() {
  local d
  for d in "$1"/lecture_[0-9][0-9]; do
    if [ -d "$d" ] && [ ! -L "$d" ]; then basename "$d"; fi
  done | LC_ALL=C sort
}
# skill_names <skills dir>: every skill folder containing SKILL.md, sorted.
skill_names() {
  local d
  for d in "$1"/*; do
    if [ -d "$d" ] && [ ! -L "$d" ] && [ -f "$d/SKILL.md" ] && [ ! -L "$d/SKILL.md" ]; then
      basename "$d"
    fi
  done | LC_ALL=C sort
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SCRIPT_DIR

DEST="${LEARNING_STUDIO_PLUGIN_DIR:-}"
LAB_ROOT="${LEARNING_STUDIO_LAB_DIR:-}"
LAB_ROOT_EXPLICIT=0
if [ -n "$LAB_ROOT" ]; then LAB_ROOT_EXPLICIT=1; fi
DRY_RUN=0
UNINSTALL=0
WITH_LAB=1
INCLUDE_BUNDLED_COURSE=0
STAGE=""
OLD=""

info() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Install the Learning Studio plugin.

Usage:
  bash install.sh [options]

Options:
  --dest DIR      Install directory. Default: $LEARNING_STUDIO_PLUGIN_DIR, else
                  ~/.gemini/config/plugins/learning-studio (the plugin folder
                  read by the Antigravity app and compatible hosts). Keep the
                  last path component "learning-studio": the host keys the
                  plugin's private data on it.
  --lab-dir DIR   Where to put your editable copy of the JAX labs. Default:
                  $LEARNING_STUDIO_LAB_DIR, else ~/learning-studio-labs.
                  Existing files there are never overwritten. It must be
                  outside the install directory and outside this bundle.
  --no-lab        Do not create the editable lab copy.
  --include-bundled-course
                  Also install the bundled course, media, and labs if present
                  in this checkout (default: install course-free so courses are
                  mounted from their Git repositories).
  --dry-run       Show what would happen; change nothing.
  --uninstall     Remove the installed plugin files. Your progress, your
                  learner repository and your lab copy are kept.
  -h, --help      Show this help.

Nothing is downloaded and nothing outside the two directories above is written.
EOF
}

abspath() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}

# Strips trailing slashes and rejects paths that are unsafe to replace.
clean_dir_arg() {
  local p="$1" label="$2"
  [ -n "$p" ] || die "$label must not be empty"
  case "$p" in
    *$'\n'*) die "$label must not contain a newline" ;;
  esac
  case "/$p/" in
    */../*) die "$label must not contain a '..' component" ;;
  esac
  p="$(abspath "$p")"
  while [ "$p" != "/" ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done
  [ "$p" != "/" ] || die "$label must not be the filesystem root"
  if [ -n "${HOME:-}" ] && [ "$p" = "${HOME%/}" ]; then
    die "$label must not be your home directory"
  fi
  printf '%s\n' "$p"
}

# Canonical form of an absolute path: symlinks are resolved (pwd -P) for the
# nearest directory that already exists, and the missing rest is appended.
# Every overlap check below compares canonical paths, so a symlinked parent or
# a not-yet-created directory cannot hide an overlap.
physical_path() {
  local p="$1" rest=""
  while [ "$p" != "/" ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done
  while [ ! -d "$p" ]; do
    rest="/$(basename "$p")$rest"
    p="$(dirname "$p")"
  done
  p="$(cd "$p" && pwd -P)"
  if [ "$p" = "/" ]; then p=""; fi
  printf '%s%s\n' "$p" "$rest"
}

is_inside() { # is_inside CHILD PARENT (strictly inside)
  case "$1/" in
    "$2"/*) return 0 ;;
    *) return 1 ;;
  esac
}

overlaps() { # overlaps A B: same directory, or one contains the other
  [ "$1" = "$2" ] || is_inside "$1" "$2" || is_inside "$2" "$1"
}

is_our_plugin() {
  [ -f "$1/plugin.json" ] &&
    grep -Eq "\"name\"[[:space:]]*:[[:space:]]*\"${PLUGIN_NAME}\"" "$1/plugin.json"
}

# True only for a directory this installer wrote: it carries the install
# marker, or (installs made before the marker existed) it is our plugin and
# has none of the files that only a source checkout or an unpacked bundle has.
is_our_install() {
  is_our_plugin "$1" || return 1
  [ -f "$1/$INSTALL_MARKER" ] && return 0
  [ ! -e "$1/install.sh" ] && [ ! -e "$1/package_portable.sh" ] &&
    [ ! -e "$1/MANIFEST.sha256" ] && [ ! -e "$1/$SIDECAR_REL/test" ]
}

dir_is_empty() {
  [ -z "$(ls -A "$1" 2>/dev/null)" ]
}

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

# recorded_path FILE KEY: a string value written by json_escape, unescaped.
recorded_path() {
  sed -n "s/^[[:space:]]*\"$2\"[[:space:]]*:[[:space:]]*\"\\(.*\\)\",\\{0,1\\}[[:space:]]*\$/\\1/p" "$1" 2>/dev/null |
    head -n 1 | sed -e 's/\\"/"/g' -e 's/\\\\/\\/g'
}

plugin_version() {
  sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    "$SCRIPT_DIR/$SIDECAR_REL/package.json" 2>/dev/null | head -n 1
}

cleanup() {
  if [ -n "$STAGE" ] && [ -d "$STAGE" ]; then rm -rf "$STAGE"; fi
  if [ -n "$OLD" ] && [ -d "$OLD" ] && dir_is_empty "$OLD"; then rmdir "$OLD"; fi
}
trap cleanup EXIT

while [ $# -gt 0 ]; do
  case "$1" in
    --dest) [ $# -ge 2 ] || die "--dest needs a directory"; DEST="$2"; shift 2 ;;
    --dest=*) DEST="${1#--dest=}"; shift ;;
    --lab-dir) [ $# -ge 2 ] || die "--lab-dir needs a directory"; LAB_ROOT="$2"; LAB_ROOT_EXPLICIT=1; shift 2 ;;
    --lab-dir=*) LAB_ROOT="${1#--lab-dir=}"; LAB_ROOT_EXPLICIT=1; shift ;;
    --no-lab) WITH_LAB=0; shift ;;
    --include-bundled-course) INCLUDE_BUNDLED_COURSE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

if [ -z "$DEST" ]; then
  [ -n "${HOME:-}" ] || die "HOME is not set; pass --dest DIR"
  DEST="$HOME/.gemini/config/plugins/$PLUGIN_NAME"
fi
DEST="$(clean_dir_arg "$DEST" "--dest")"

if [ "$(basename "$DEST")" != "$PLUGIN_NAME" ]; then
  warn "the install directory is not named '$PLUGIN_NAME'; the host keys plugin data on that name, so progress will not be shared with a default install"
fi

# A symlink here is usually a Marketplace install that tracks its source.
if [ -L "$DEST" ]; then
  die "$DEST is a symlink (probably a Marketplace install). Remove it in the host's plugin settings first, or choose another --dest."
fi
if [ -e "$DEST" ] && [ ! -d "$DEST" ]; then
  die "$DEST exists and is not a directory"
fi

# ---------------------------------------------------------------------------
# Locate the labs, then refuse every overlap BEFORE anything is changed.
# This runs for --uninstall too: neither mode may ever remove or replace the
# tree it is running from, the lab sources, or the learner's editable labs.
# ---------------------------------------------------------------------------

COURSE_SRC=""
MEDIA_SRC=""
LABS_SRC=""
if [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ]; then
  if [ -f "$SCRIPT_DIR/$SIDECAR_REL/curriculum/course.json" ] && [ ! -L "$SCRIPT_DIR/$SIDECAR_REL/curriculum/course.json" ]; then
    COURSE_SRC="$SCRIPT_DIR/$SIDECAR_REL/curriculum"            # unpacked bundle with bundled course
    if [ -d "$SCRIPT_DIR/$SIDECAR_REL/media" ] && [ ! -L "$SCRIPT_DIR/$SIDECAR_REL/media" ]; then
      MEDIA_SRC="$SCRIPT_DIR/$SIDECAR_REL/media"
    fi
  elif [ -f "$SCRIPT_DIR/../courses/$BUNDLED_SERIES_ID/course.json" ] && [ ! -L "$SCRIPT_DIR/../courses/$BUNDLED_SERIES_ID/course.json" ]; then
    COURSE_SRC="$(cd "$SCRIPT_DIR/../courses/$BUNDLED_SERIES_ID" && pwd -P)"  # source checkout
    if [ -d "$COURSE_SRC/media" ] && [ ! -L "$COURSE_SRC/media" ]; then
      MEDIA_SRC="$COURSE_SRC/media"
    fi
  fi
  if [ -n "$(lab_names "$SCRIPT_DIR/labs")" ]; then
    LABS_SRC="$SCRIPT_DIR/labs"                               # unpacked bundle with labs
  elif [ -n "$(lab_names "$SCRIPT_DIR/../labs")" ]; then
    LABS_SRC="$(cd "$SCRIPT_DIR/../labs" && pwd -P)"          # source checkout
  fi
fi

HAVE_COURSE=0
if [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ] && [ -n "$COURSE_SRC" ]; then
  HAVE_COURSE=1
fi
LAB_NAMES=""
if [ "$HAVE_COURSE" -eq 1 ] && [ -n "$LABS_SRC" ]; then
  LAB_NAMES="$(lab_names "$LABS_SRC")"
fi
LAB_COUNT=0
for lab in $LAB_NAMES; do LAB_COUNT=$((LAB_COUNT + 1)); done
LAB_LIST="$(printf '%s' "$LAB_NAMES" | tr '\n' ' ')"
LAB_LIST="${LAB_LIST% }"

# Resolve LAB_ROOT only when labs will actually be installed (LAB_COUNT > 0),
# or on --uninstall when the caller explicitly named it (for overlap checks).
if [ "$UNINSTALL" -eq 1 ]; then
  if [ "$WITH_LAB" -eq 1 ] && [ "$LAB_ROOT_EXPLICIT" -eq 1 ]; then
    LAB_ROOT="$(clean_dir_arg "$LAB_ROOT" "--lab-dir")"
  else
    LAB_ROOT=""
  fi
elif [ "$WITH_LAB" -eq 1 ] && [ "$LAB_COUNT" -gt 0 ]; then
  if [ -z "$LAB_ROOT" ]; then
    [ -n "${HOME:-}" ] || die "HOME is not set; pass --lab-dir DIR or --no-lab"
    LAB_ROOT="$HOME/learning-studio-labs"
  fi
  LAB_ROOT="$(clean_dir_arg "$LAB_ROOT" "--lab-dir")"
else
  LAB_ROOT=""
fi

DEST_REAL="$(physical_path "$DEST")"
if [ -n "${HOME:-}" ] && [ "$DEST_REAL" = "$(physical_path "${HOME%/}")" ]; then
  die "--dest must not be your home directory"
fi
if overlaps "$DEST_REAL" "$SCRIPT_DIR"; then
  die "--dest must be outside the directory you are installing from ($SCRIPT_DIR)"
fi
if [ -n "$COURSE_SRC" ] && overlaps "$DEST_REAL" "$COURSE_SRC"; then
  die "--dest must be outside the course sources ($COURSE_SRC)"
fi
if [ -n "$LABS_SRC" ] && overlaps "$DEST_REAL" "$LABS_SRC"; then
  die "--dest must be outside the lab sources ($LABS_SRC)"
fi

LAB_ROOT_REAL=""
if [ -n "$LAB_ROOT" ]; then
  LAB_ROOT_REAL="$(physical_path "$LAB_ROOT")"
  if [ -n "${HOME:-}" ] && [ "$LAB_ROOT_REAL" = "$(physical_path "${HOME%/}")" ]; then
    die "--lab-dir must not be your home directory"
  fi
  if overlaps "$LAB_ROOT_REAL" "$DEST_REAL"; then
    die "--lab-dir ($LAB_ROOT) and --dest ($DEST) must not contain each other: the install directory is replaced on every reinstall and removed on uninstall, which would delete your lab work"
  fi
  if overlaps "$LAB_ROOT_REAL" "$SCRIPT_DIR"; then
    die "--lab-dir must be outside the directory you are installing from ($SCRIPT_DIR)"
  fi
  if [ -n "$COURSE_SRC" ] && overlaps "$LAB_ROOT_REAL" "$COURSE_SRC"; then
    die "--lab-dir must be outside the course sources ($COURSE_SRC)"
  fi
  if [ -n "$LABS_SRC" ] && overlaps "$LAB_ROOT_REAL" "$LABS_SRC"; then
    die "--lab-dir must be outside the lab sources ($LABS_SRC)"
  fi
fi

if [ -d "$DEST" ] && ! dir_is_empty "$DEST"; then
  if ! is_our_plugin "$DEST"; then
    die "$DEST is not empty and is not a $PLUGIN_NAME install; refusing to replace or remove it"
  fi
  if ! is_our_install "$DEST"; then
    die "$DEST looks like a $PLUGIN_NAME source tree or unpacked bundle, not an install (no $INSTALL_MARKER); refusing to replace or remove it"
  fi
  # An older install may have recorded an editable lab inside the install
  # directory. Replacing or removing the directory would delete that work.
  OLD_INFO="$DEST/$SIDECAR_REL/install_info.json"
  if [ -f "$OLD_INFO" ]; then
    for key in lab_root lab_dir; do
      old_lab="$(recorded_path "$OLD_INFO" "$key")"
      case "$old_lab" in
        /*)
          old_lab_real="$(physical_path "$old_lab")"
          if [ -d "$old_lab_real" ] && { [ "$old_lab_real" = "$DEST_REAL" ] || is_inside "$old_lab_real" "$DEST_REAL"; }; then
            die "your editable lab copy ($old_lab) is inside the install directory ($DEST). Move it somewhere else first (for example: mv \"$old_lab\" \"\$HOME/learning-studio-labs\"), then run this again with --lab-dir pointing at its new place."
          fi
          ;;
      esac
    done
  fi
fi

# ---------------------------------------------------------------------------
# Uninstall
# ---------------------------------------------------------------------------

if [ "$UNINSTALL" -eq 1 ]; then
  if [ ! -d "$DEST" ]; then
    info "Nothing to uninstall: $DEST does not exist."
    exit 0
  fi
  if dir_is_empty "$DEST"; then
    if [ "$DRY_RUN" -eq 1 ]; then info "[dry run] would remove the empty directory $DEST"; exit 0; fi
    rmdir "$DEST"
    info "Removed the empty directory $DEST"
    exit 0
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry run] would remove $DEST"
    exit 0
  fi
  rm -rf "$DEST"
  info "Removed $DEST"
  info "Kept: your progress and learner repository (host plugin data) and your lab copy."
  exit 0
fi

# ---------------------------------------------------------------------------
# Check the source tree
# ---------------------------------------------------------------------------

for required in \
  plugin.json mcp_config.json assets/logo.svg rules/AGENTS.md \
  "$SIDECAR_REL/sidecar.json" "$SIDECAR_REL/package.json" "$SIDECAR_REL/main.mjs"; do
  [ -f "$SCRIPT_DIR/$required" ] || die "incomplete source tree: missing $required"
done
for required in skills "$SIDECAR_REL/lib" "$SIDECAR_REL/public" "$SIDECAR_REL/vendor"; do
  [ -d "$SCRIPT_DIR/$required" ] || die "incomplete source tree: missing $required/"
done
if [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ] && [ "$HAVE_COURSE" -eq 0 ]; then
  warn "no bundled course found (expected ../courses/$BUNDLED_SERIES_ID or $SIDECAR_REL/curriculum); installing course-free"
fi

# Verify unpacked portable bundle integrity (transfer corruption / accidental-
# modification check, not cryptographic authenticity). In a portable or
# platform bundle, MANIFEST.sha256 is mandatory and must match the exact file
# set on disk as well as every file's SHA-256 checksum.
IS_PORTABLE_BUNDLE=0
if [ -f "$SCRIPT_DIR/MANIFEST.sha256" ] || [ -L "$SCRIPT_DIR/MANIFEST.sha256" ] || \
   [ -d "$SCRIPT_DIR/catalog_repo" ] || [ -f "$SCRIPT_DIR/mcp/server.mjs" ] || \
   [ -f "$SCRIPT_DIR/.learning-studio-platform-bundle" ]; then
  IS_PORTABLE_BUNDLE=1
fi
if [ "$IS_PORTABLE_BUNDLE" -eq 1 ]; then
  manifest="$SCRIPT_DIR/MANIFEST.sha256"
  if [ ! -f "$manifest" ] || [ -L "$manifest" ]; then
    die "MANIFEST.sha256 is missing or is a symlink in this portable bundle; refusing to install"
  fi
  if [ ! -s "$manifest" ]; then
    die "MANIFEST.sha256 is empty; refusing to install"
  fi
  bad_lines="$(LC_ALL=C grep -nvE '^[0-9a-f]{64}  [^/[:space:]][^[:cntrl:]]*$' "$manifest" | head -n 10 || true)"
  if [ -n "$bad_lines" ]; then
    printf '%s\n' "$bad_lines" >&2
    die "MANIFEST.sha256 contains malformed entries; refusing to install"
  fi
  manifest_paths_raw="$(sed 's/^[0-9a-f]\{64\}  //' "$manifest")"
  if printf '%s\n' "$manifest_paths_raw" | grep -Eq '(^|/)(\.\.|\.)(/|$)'; then
    die "MANIFEST.sha256 contains unsafe relative paths; refusing to install"
  fi
  manifest_paths_sorted="$(printf '%s\n' "$manifest_paths_raw" | LC_ALL=C sort)"
  if [ "$(printf '%s\n' "$manifest_paths_sorted" | wc -l | tr -d '[:space:]')" != \
       "$(printf '%s\n' "$manifest_paths_sorted" | LC_ALL=C sort -u | wc -l | tr -d '[:space:]')" ]; then
    die "MANIFEST.sha256 contains duplicate file entries; refusing to install"
  fi
  for core in \
    plugin.json mcp_config.json assets/logo.svg rules/AGENTS.md skills/learning-tutor/SKILL.md \
    "$SIDECAR_REL/sidecar.json" "$SIDECAR_REL/package.json" "$SIDECAR_REL/main.mjs"; do
    if ! printf '%s\n' "$manifest_paths_sorted" | grep -Fxq "$core"; then
      die "MANIFEST.sha256 is missing required core entry: $core"
    fi
  done
  actual_paths="$(cd "$SCRIPT_DIR" && find . \( -type f -o -type l \) ! -path './MANIFEST.sha256' | sed 's|^\./||' | LC_ALL=C sort)"
  extra_files="$(LC_ALL=C comm -23 <(printf '%s\n' "$actual_paths") <(printf '%s\n' "$manifest_paths_sorted"))"
  if [ -n "$extra_files" ]; then
    printf 'error: unmanifested extra file(s) found in bundle:\n%s\n' "$(printf '%s\n' "$extra_files" | sed 's/^/  /')" >&2
    die "MANIFEST.sha256 file-set verification failed; refusing to install a modified bundle"
  fi
  missing_files="$(LC_ALL=C comm -13 <(printf '%s\n' "$actual_paths") <(printf '%s\n' "$manifest_paths_sorted"))"
  if [ -n "$missing_files" ]; then
    printf 'error: manifested file(s) missing from bundle:\n%s\n' "$(printf '%s\n' "$missing_files" | sed 's/^/  /')" >&2
    die "MANIFEST.sha256 file-set verification failed; refusing to install an incomplete bundle"
  fi
  manifest_out=""
  if command -v sha256sum >/dev/null 2>&1; then
    if ! manifest_out="$(cd "$SCRIPT_DIR" && sha256sum -c MANIFEST.sha256 2>&1)"; then
      printf '%s\n' "$manifest_out" >&2
      die "MANIFEST.sha256 verification failed; refusing to install a modified or corrupted bundle"
    fi
  elif command -v shasum >/dev/null 2>&1; then
    if ! manifest_out="$(cd "$SCRIPT_DIR" && shasum -a 256 -c MANIFEST.sha256 2>&1)"; then
      printf '%s\n' "$manifest_out" >&2
      die "MANIFEST.sha256 verification failed; refusing to install a modified or corrupted bundle"
    fi
  else
    warn "MANIFEST.sha256 is present, but neither sha256sum nor shasum was found; skipping checksum verification"
  fi
fi
SKILL_NAMES="$(skill_names "$SCRIPT_DIR/skills")"
[ -n "$SKILL_NAMES" ] || die "incomplete source tree: no skills with SKILL.md found under skills/"
[ -f "$SCRIPT_DIR/skills/learning-tutor/SKILL.md" ] || die "incomplete source tree: missing skills/learning-tutor/SKILL.md"
SKILL_COUNT=0
for s in $SKILL_NAMES; do SKILL_COUNT=$((SKILL_COUNT + 1)); done
SKILL_LIST="$(printf '%s' "$SKILL_NAMES" | tr '\n' ' ')"
SKILL_LIST="${SKILL_LIST% }"
MCP_SRC=""
if [ -f "$SCRIPT_DIR/mcp/server.mjs" ] && [ ! -L "$SCRIPT_DIR/mcp/server.mjs" ]; then
  MCP_SRC="$SCRIPT_DIR/mcp/server.mjs"                         # unpacked portable bundle
elif [ -f "$SCRIPT_DIR/../core/mcp/server.mjs" ] && [ ! -L "$SCRIPT_DIR/../core/mcp/server.mjs" ]; then
  MCP_SRC="$(cd "$SCRIPT_DIR/../core/mcp" && pwd -P)/server.mjs" # source checkout
fi
HAVE_MEDIA=0
if [ "$HAVE_COURSE" -eq 1 ] && [ -n "$MEDIA_SRC" ]; then
  HAVE_MEDIA=1
fi
HAVE_CATALOG=1
if [ ! -f "$SCRIPT_DIR/$SIDECAR_REL/catalog/catalog.json" ]; then
  HAVE_CATALOG=0
  warn "no bundled course catalog found; Explore will list only the courses already installed"
fi

VERSION="$(plugin_version)"
VERSION="${VERSION:-unknown}"

# ---------------------------------------------------------------------------
# Environment checks (warnings only)
# ---------------------------------------------------------------------------

if command -v node >/dev/null 2>&1; then
  node_version="$(node -e 'process.stdout.write(process.versions.node)' 2>/dev/null || true)"
  node_major="${node_version%%.*}"
  node_rest="${node_version#*.}"
  node_minor="${node_rest%%.*}"
  case "$node_major.$node_minor" in
    *[!0-9.]*|.*|*.) warn "could not read the Node.js version; Learning Studio needs Node.js >=22.21 <23 or >=24.5" ;;
    *)
      if [ "$node_major" -lt 22 ] || { [ "$node_major" -eq 22 ] && [ "$node_minor" -lt 21 ]; }; then
        warn "Node.js $node_version found; Learning Studio needs Node.js >=22.21 <23 or >=24.5 (required for sandbox HTTPS_PROXY support)"
      elif [ "$node_major" -eq 23 ] || { [ "$node_major" -eq 24 ] && [ "$node_minor" -lt 5 ]; }; then
        warn "Node.js $node_version found; Node.js 23.x and 24.0–24.4 lack sandbox HTTPS_PROXY support in built-in fetch. Use Node.js >=22.21 <23 or >=24.5."
      fi
      ;;
  esac
else
  warn "node was not found on PATH. The host starts the sidecar with 'node main.mjs'; install Node.js >=22.21 <23 or >=24.5 unless your host provides its own runtime."
fi
if ! command -v git >/dev/null 2>&1; then
  warn "git was not found on PATH. Learning Studio keeps your progress in a private local Git repository; without git it runs in plain-file mode without Git history."
fi

# ---------------------------------------------------------------------------
# Plan
# ---------------------------------------------------------------------------

info "Learning Studio $VERSION"
info "  from    : $SCRIPT_DIR"
if [ -d "$DEST" ] && ! dir_is_empty "$DEST"; then
  info "  plugin  : $DEST (existing install will be replaced)"
else
  info "  plugin  : $DEST"
fi
info "  skills  : $SKILL_LIST ($SKILL_COUNT)"
if [ -n "$MCP_SRC" ]; then
  info "  mcp     : $DEST/mcp/server.mjs"
fi
if [ "$LAB_COUNT" -gt 0 ]; then
  info "  labs    : $DEST/labs/{$LAB_LIST} (pristine copy)"
  if [ "$WITH_LAB" -eq 1 ]; then
    info "  your lab: $LAB_ROOT/{$LAB_LIST} (editable; existing files are kept)"
  fi
fi

if [ "$DRY_RUN" -eq 1 ]; then
  extra_parts=""
  if [ "$HAVE_COURSE" -eq 1 ]; then extra_parts=",curriculum/"; fi
  if [ "$HAVE_MEDIA" -eq 1 ]; then extra_parts="$extra_parts,media/"; fi
  if [ "$HAVE_CATALOG" -eq 1 ]; then extra_parts="$extra_parts,catalog/"; fi
  mcp_part=""
  if [ -n "$MCP_SRC" ]; then mcp_part=" mcp/server.mjs,"; fi
  info ""
  info "[dry run] would copy: plugin.json, mcp_config.json, README.md, assets/, rules/, skills/{$SKILL_LIST},$mcp_part"
  info "          $SIDECAR_REL/{sidecar.json,package.json,main.mjs,lib/,public/,vendor/$extra_parts}"
  info "          (tests, BUILD files, caches and temporary files are left out)"
  info "[dry run] no files were changed."
  exit 0
fi

# ---------------------------------------------------------------------------
# Stage next to the destination, then swap in one rename
# ---------------------------------------------------------------------------

DEST_PARENT="$(dirname "$DEST")"
mkdir -p "$DEST_PARENT"
STAGE="$(mktemp -d "$DEST_PARENT/.${PLUGIN_NAME}.staging.XXXXXX")"

copy_file() {
  mkdir -p "$(dirname "$STAGE/$1")"
  cp "$SCRIPT_DIR/$1" "$STAGE/$1"
}
copy_dir() {
  mkdir -p "$(dirname "$STAGE/$1")"
  cp -R "$SCRIPT_DIR/$1" "$STAGE/$1"
}

copy_file plugin.json
copy_file mcp_config.json
if [ -f "$SCRIPT_DIR/README.md" ]; then
  sed '/<!-- host-internal:start/,/<!-- host-internal:end -->/d' "$SCRIPT_DIR/README.md" > "$STAGE/README.md"
fi
copy_dir assets
copy_dir rules
mkdir -p "$STAGE/skills"
for skill in $SKILL_NAMES; do
  cp -R "$SCRIPT_DIR/skills/$skill" "$STAGE/skills/$skill"
done
if [ -n "$MCP_SRC" ]; then
  mkdir -p "$STAGE/mcp"
  cp "$MCP_SRC" "$STAGE/mcp/server.mjs"
fi
copy_file "$SIDECAR_REL/sidecar.json"
copy_file "$SIDECAR_REL/package.json"
copy_file "$SIDECAR_REL/main.mjs"
copy_dir "$SIDECAR_REL/lib"
copy_dir "$SIDECAR_REL/vendor"
copy_dir "$SIDECAR_REL/public"
if [ "$HAVE_COURSE" -eq 1 ]; then copy_course_curriculum "$COURSE_SRC" "$STAGE/$SIDECAR_REL/curriculum"; fi
if [ "$HAVE_MEDIA" -eq 1 ]; then cp -R "$MEDIA_SRC" "$STAGE/$SIDECAR_REL/media"; fi
# The offline snapshot of the parent course catalog (one JSON file).
if [ "$HAVE_CATALOG" -eq 1 ]; then copy_file "$SIDECAR_REL/catalog/catalog.json"; fi
if [ "$HAVE_COURSE" -eq 1 ]; then
  for lab in $LAB_NAMES; do
    copy_lab "$LABS_SRC/$lab" "$STAGE/labs/$lab"
  done
fi

# Leave out build metadata, caches, temporary files and stale install notes.
find "$STAGE" -type d \( -name '__pycache__' -o -name '.pytest_cache' -o -name 'node_modules' -o -name '.git' \) -prune -exec rm -rf {} +
find "$STAGE" -type f \( -name 'BUILD' -o -name 'BUILD.bazel' -o -name '*.pyc' -o -name '*.tmp' -o -name '.DS_Store' -o -name 'install_info.json' -o -name "$INSTALL_MARKER" \) -exec rm -f {} +
if [ -n "$(find "$STAGE" -type l -print | head -n 1)" ]; then
  die "the source tree contains symbolic links, which are not installed"
fi
find "$STAGE" -type d -exec chmod 755 {} +
find "$STAGE" -type f -exec chmod 644 {} +

INSTALLED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# Editable lab copy: add what is missing, never overwrite the learner's work.
LAB_COPIED=0
LAB_KEPT=0
LAB_TARGET=""
if [ "$WITH_LAB" -eq 1 ] && [ "$LAB_COUNT" -gt 0 ]; then
  mkdir -p "$LAB_ROOT"
  LAB_TARGET="$(cd "$LAB_ROOT" && pwd -P)"
  # The directory now exists, so its canonical path is final: check once more.
  if overlaps "$LAB_TARGET" "$DEST_REAL" || overlaps "$LAB_TARGET" "$SCRIPT_DIR" || overlaps "$LAB_TARGET" "$LABS_SRC"; then
    die "--lab-dir must be outside the install directory and the directory you are installing from"
  fi
  for lab in $LAB_NAMES; do
    mkdir -p "$LAB_TARGET/$lab"
    while IFS= read -r rel; do
      rel="${rel#./}"
      if [ -e "$LAB_TARGET/$lab/$rel" ] || [ -L "$LAB_TARGET/$lab/$rel" ]; then
        LAB_KEPT=$((LAB_KEPT + 1))
      else
        mkdir -p "$(dirname "$LAB_TARGET/$lab/$rel")"
        cp "$STAGE/labs/$lab/$rel" "$LAB_TARGET/$lab/$rel"
        LAB_COPIED=$((LAB_COPIED + 1))
      fi
    done < <(cd "$STAGE/labs/$lab" && find . -type f | LC_ALL=C sort)
  done

  # Tells the sidecar where the editable labs live (shown on exercise cards):
  # lab_root holds one lecture_NN folder per shipped lab; lab_dir is kept for
  # the Lecture 1 lab so older sidecars still find it.
  {
    printf '{\n  "lab_root": "%s",\n' "$(json_escape "$LAB_TARGET")"
    if [ -d "$LAB_TARGET/lecture_01" ]; then
      printf '  "lab_dir": "%s",\n' "$(json_escape "$LAB_TARGET/lecture_01")"
    fi
    printf '  "installed_at": "%s"\n}\n' "$INSTALLED_AT"
  } > "$STAGE/$SIDECAR_REL/install_info.json"
  chmod 644 "$STAGE/$SIDECAR_REL/install_info.json"
fi

# The marker that lets a later reinstall or --uninstall recognise this
# directory as an install (and never mistake a source tree for one).
printf 'plugin=%s\nversion=%s\ninstalled_at=%s\n' "$PLUGIN_NAME" "$VERSION" "$INSTALLED_AT" > "$STAGE/$INSTALL_MARKER"
chmod 644 "$STAGE/$INSTALL_MARKER"

FILE_COUNT="$(find "$STAGE" -type f | wc -l | tr -d '[:space:]')"

if [ -d "$DEST" ]; then
  OLD="$(mktemp -d "$DEST_PARENT/.${PLUGIN_NAME}.previous.XXXXXX")"
  mv "$DEST" "$OLD/previous"
  if ! mv "$STAGE" "$DEST"; then
    mv "$OLD/previous" "$DEST"
    die "could not move the new files into place; the previous install was restored"
  fi
  rm -rf "$OLD"
  OLD=""
else
  mv "$STAGE" "$DEST"
fi
STAGE=""

# ---------------------------------------------------------------------------
# Report
# ---------------------------------------------------------------------------

info ""
info "Installed Learning Studio $VERSION ($FILE_COUNT files) in $DEST"
if [ -n "$LAB_TARGET" ]; then
  info "Editable labs: $LAB_TARGET/{$LAB_LIST} ($LAB_COPIED added, $LAB_KEPT kept)"
fi
cat <<EOF

Next steps
  1. Restart the host so it picks up the plugin (reload the host window, or
     restart the Antigravity app). If Learning Studio was already running,
     restart its sidecar from the plugin settings instead.
  2. Make sure the plugin is enabled.
       Antigravity  : agy plugin list   (then: agy plugin enable $PLUGIN_NAME)
       Other hosts  : enable "Learning Studio" in the host's plugin settings
  3. Open "Learning Studio" under Extensions in the left sidebar for the full
     studio, or use its toolbar icon inside a conversation for the companion.
EOF
if [ -n "$LAB_TARGET" ] && [ -d "$LAB_TARGET/lecture_01" ]; then
  cat <<EOF
  4. Lecture 1 JAX lab (Python 3.11 or 3.12, in a fresh virtual environment):
       cd "$LAB_TARGET/lecture_01"
       python -m pip install -r requirements.txt
       LAB_STARTER=1 python -m pytest lab_test.py::BudgetTest
     Lectures without a bundled lab folder give a guided implementation spec
     that you build in your own workspace and assess yourself.
EOF
else
  cat <<EOF
  4. Mount a course repository:
       Open Explore or Settings > Repositories & Sync > Add Course by Git URL,
       connect a parent catalog.json, or click "+ Create Course" to build one.
EOF
fi
cat <<EOF

Your progress, gaps and private learner repository live in the host's plugin
data directory, not in $DEST.
Reinstalling or uninstalling the plugin does not touch them.
EOF
