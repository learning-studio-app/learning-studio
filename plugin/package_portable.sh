#!/usr/bin/env bash
#
# Packages Learning Studio for use outside this source tree.
#
#   bash package_portable.sh [--out DIR] [--include-bundled-course]
#       Writes learning-studio-portable-<version>.tar.gz: a lightweight,
#       course-free plugin bundle (sidecar UI, 8 portable skills, MCP server,
#       parent catalog snapshot, install.sh) that unpacks anywhere and installs
#       with `bash learning-studio/install.sh`. Courses live in their own Git
#       repositories and are mounted as submodules. Pass
#       --include-bundled-course only if you explicitly want an offline
#       all-in-one bundle that embeds curriculum/, media/, and labs/.
#       The staged bundle is audited before it is archived: packaging fails if
#       any file still carries a host-internal name or path.
#
#   bash package_portable.sh --series-export DIR [--no-tarball]
#       Also writes the course as a stand-alone "series" directory, ready for
#       `git init`, so it can be hosted in its own Git repository and mounted
#       by learners as a submodule. Because the default plugin is course-free,
#       the export uses the course's canonical mount slug (see --series-id; a
#       distinct slug such as -remote is used only with --include-bundled-course).
#
#   bash package_portable.sh --catalog-export DIR [--no-tarball]
#       Also writes the parent course catalog as a stand-alone directory
#       (catalog.json, its JSON Schema and a README), ready for `git init`, so
#       it can be hosted in its own repository and referred to remotely by
#       its HTTPS address.
#
# No network access. Output never goes inside the source tree.

set -euo pipefail

readonly PLUGIN_NAME="learning-studio"
readonly SIDECAR_REL="sidecars/learning_studio"
# Canonical slug of the flagship course series (used when exporting or with
# --include-bundled-course).
readonly BUNDLED_SERIES_ID="llm-research-engineer-2027"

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
# lab_names <labs dir>: the lecture_NN lab folders it holds, sorted, one per line.
lab_names() {
  local d
  for d in "$1"/lecture_[0-9][0-9]; do
    if [ -d "$d" ] && [ ! -L "$d" ]; then basename "$d"; fi
  done | LC_ALL=C sort
}
# copy_course_curriculum <course_src> <dest_curriculum_dir>: copies course
# content without media/ or labs/, which sit beside curriculum/ in a bundled
# plugin or engine layout.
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
# copy_labs <destination labs dir>: every shipped lab, each through the allowlist.
copy_labs() {
  local lab
  mkdir -p "$1"
  for lab in $LAB_NAMES; do
    copy_lab "$LABS_SRC/$lab" "$1/$lab"
  done
}
# copy_nanolm <source nanolm dir> <destination nanolm dir>: copies only
# portable Python, Markdown, and plain-text corpus files (excluding BUILD,
# caches, and symlinks).
copy_nanolm() {
  local src="$1" dest="$2" rel
  mkdir -p "$dest"
  while IFS= read -r rel; do
    rel="${rel#./}"
    case "$rel" in
      *__pycache__/*|*.pytest_cache/*|*.git/*) continue ;;
      BUILD|*/BUILD|BUILD.bazel|*/BUILD.bazel) continue ;;
      *.py|*.md|*.txt)
        if [ -f "$src/$rel" ] && [ ! -L "$src/$rel" ]; then
          mkdir -p "$dest/$(dirname "$rel")"
          cp "$src/$rel" "$dest/$rel"
        fi
        ;;
    esac
  done < <(cd "$src" && find . -type d \( -name '__pycache__' -o -name '.pytest_cache' -o -name '.git' \) -prune -o -type f -print | LC_ALL=C sort)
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
# copy_skills <destination skills dir>: every discovered skill directory.
copy_skills() {
  local skill
  mkdir -p "$1"
  for skill in $SKILL_NAMES; do
    cp -R "$SCRIPT_DIR/skills/$skill" "$1/$skill"
  done
}
# Fixed timestamp for reproducible archives (2026-01-01T00:00:00Z) unless the
# caller sets SOURCE_DATE_EPOCH. It is in the past so that extracting the
# bundle never warns about future timestamps.
readonly DEFAULT_EPOCH=1767225600

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SCRIPT_DIR

OUT="${TMPDIR:-/tmp}/learning-studio-dist"
SERIES_EXPORT=""
CATALOG_EXPORT=""
MCP_EXPORT=""
# Canonical mount slug for the exported course series. Because the portable
# plugin is course-free by default, the series repo uses its canonical slug.
SERIES_ID="$BUNDLED_SERIES_ID"
SERIES_ID_EXPLICIT=0
INCLUDE_BUNDLED_COURSE=0
MAKE_TARBALL=1
STAGE=""

info() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Package Learning Studio as a portable bundle and, optionally, export the course
as a stand-alone series directory and the parent course catalog as a
stand-alone catalog directory.

Usage:
  bash package_portable.sh [options]

Options:
  --out DIR             Where to write the tarball.
                        Default: ${TMPDIR:-/tmp}/learning-studio-dist
  --include-bundled-course
                        Embed curriculum/, media/, and labs/ inside the
                        portable plugin/MCP bundle for offline demos. By
                        default the plugin ships course-free and loads courses
                        from their own Git repositories.
  --series-export DIR   Also write the course series tree to DIR (must be
                        missing or empty): course.json, concept_graph.json,
                        lectures/, schemas/, examples/, media/, labs/,
                        nanolm/ (when present), README.md
  --series-id SLUG      Mount slug suggested in the generated README.
                        Default: llm-research-engineer-2027 (or
                        llm-research-engineer-2027-remote when combined with
                        --include-bundled-course).
  --catalog-export DIR  Also write the parent course catalog to DIR (must be
                        missing or empty): catalog.json, README.md,
                        schemas/catalog.schema.json. Host it in its own
                        repository and connect to it from Explore.
  --mcp-export DIR      Also write a self-contained stdio MCP server bundle to
                        DIR (must be missing or empty): mcp/server.mjs, engine/,
                        skills/, README.md.
  --no-tarball          Skip the tarball (use with --series-export,
                        --catalog-export, or --mcp-export).
  -h, --help            Show this help.

Set SOURCE_DATE_EPOCH to control the timestamps stored in the archive.
EOF
}

abspath() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}

# Absolute path with symlinks resolved for the part that already exists.
physical_path() {
  local p rest=""
  case "/$1/" in
    */../*) die "paths must not contain a '..' component: $1" ;;
  esac
  case "$1" in
    *$'\n'*) die "paths must not contain a newline" ;;
  esac
  p="$(abspath "$1")"
  while [ "$p" != "/" ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done
  while [ ! -d "$p" ]; do
    rest="/$(basename "$p")$rest"
    p="$(dirname "$p")"
  done
  p="$(cd "$p" && pwd -P)"
  if [ "$p" = "/" ]; then p=""; fi
  printf '%s%s\n' "$p" "$rest"
}

is_inside() { # is_inside CHILD PARENT (also true when equal)
  [ "$1" = "$2" ] && return 0
  case "$1/" in
    "$2"/*) return 0 ;;
    *) return 1 ;;
  esac
}

dir_is_empty() {
  [ -z "$(ls -A "$1" 2>/dev/null)" ]
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | sed 's/^.*= *//'
  else
    return 1
  fi
}

json_string_field() { # json_string_field FILE KEY: first top-level-looking "KEY": "value"
  sed -n "s/^[[:space:]]*\"$2\"[[:space:]]*:[[:space:]]*\"\\(.*\\)\",\\{0,1\\}[[:space:]]*\$/\\1/p" "$1" 2>/dev/null | head -n 1
}

# Removes build metadata, caches and local state; normalises modes.
scrub_tree() {
  find "$1" -type d \( -name '__pycache__' -o -name '.pytest_cache' -o -name 'node_modules' -o -name '.git' \) -prune -exec rm -rf {} +
  find "$1" -type f \( -name 'BUILD' -o -name 'BUILD.bazel' -o -name '*.pyc' -o -name '*.tmp' -o -name '.DS_Store' -o -name 'install_info.json' \) -exec rm -f {} +
  if [ -n "$(find "$1" -type l -print | head -n 1)" ]; then
    die "the source tree contains symbolic links, which are not packaged"
  fi
  find "$1" -type d -exec chmod 755 {} +
  find "$1" -type f -exec chmod 644 {} +
}

# Portability gate. Everything staged here leaves this source tree, so it must
# not name the internal host, its paths or its build environment. The pattern
# is assembled from pieces so that this script, which is itself part of the
# bundle, never matches its own audit.
readonly LEAK_PATTERN="jet""ski|goo""gle3|cloud""top|anuj""jamwal|corp\\.goo""gle\\.com|blaze-for-""agents|(^|[^a-zA-Z0-9._-])/goo""gle/|(^|[^a-zA-Z0-9_/])g""o/[a-z0-9][a-z0-9_-]+|\\bast""ra\\b"
audit_portable_tree() { # audit_portable_tree DIR LABEL
  local hits
  hits="$(cd "$1" && LC_ALL=C grep -rIinE -- "$LEAK_PATTERN" . 2>/dev/null | cut -c1-200 | head -n 40 || true)"
  if [ -n "$hits" ]; then
    printf 'error: the staged %s still contains host-internal names or paths:\n' "$2" >&2
    printf '%s\n' "$hits" | sed 's/^/  /' >&2
    die "portability audit failed; reword the lines above (or move them inside the README's host-internal block) and package again"
  fi
  # File and directory names are checked too.
  hits="$(cd "$1" && find . -print | LC_ALL=C grep -iE -- "$LEAK_PATTERN" | head -n 20 || true)"
  if [ -n "$hits" ]; then
    printf 'error: the staged %s has host-internal file names:\n%s\n' "$2" "$hits" >&2
    die "portability audit failed"
  fi
}

cleanup() {
  if [ -n "$STAGE" ] && [ -d "$STAGE" ]; then rm -rf "$STAGE"; fi
}
trap cleanup EXIT

while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || die "--out needs a directory"; OUT="$2"; shift 2 ;;
    --out=*) OUT="${1#--out=}"; shift ;;
    --series-export) [ $# -ge 2 ] || die "--series-export needs a directory"; SERIES_EXPORT="$2"; shift 2 ;;
    --series-export=*) SERIES_EXPORT="${1#--series-export=}"; shift ;;
    --series-id) [ $# -ge 2 ] || die "--series-id needs a slug"; SERIES_ID="$2"; SERIES_ID_EXPLICIT=1; shift 2 ;;
    --series-id=*) SERIES_ID="${1#--series-id=}"; SERIES_ID_EXPLICIT=1; shift ;;
    --include-bundled-course) INCLUDE_BUNDLED_COURSE=1; shift ;;
    --catalog-export) [ $# -ge 2 ] || die "--catalog-export needs a directory"; CATALOG_EXPORT="$2"; shift 2 ;;
    --catalog-export=*) CATALOG_EXPORT="${1#--catalog-export=}"; shift ;;
    --mcp-export) [ $# -ge 2 ] || die "--mcp-export needs a directory"; MCP_EXPORT="$2"; shift 2 ;;
    --mcp-export=*) MCP_EXPORT="${1#--mcp-export=}"; shift ;;
    --no-tarball) MAKE_TARBALL=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

if [ "$MAKE_TARBALL" -eq 0 ] && [ -z "$SERIES_EXPORT" ] && [ -z "$CATALOG_EXPORT" ] && [ -z "$MCP_EXPORT" ]; then
  die "--no-tarball without --series-export, --catalog-export, or --mcp-export leaves nothing to do"
fi
if ! printf '%s' "$SERIES_ID" | grep -Eq '^[a-z0-9][a-z0-9_-]{0,63}$'; then
  die "--series-id must match [a-z0-9][a-z0-9_-]{0,63}"
fi
if [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ] && [ "$SERIES_ID_EXPLICIT" -eq 0 ]; then
  SERIES_ID="${BUNDLED_SERIES_ID}-remote"
fi
if [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ] && [ "$SERIES_ID" = "$BUNDLED_SERIES_ID" ]; then
  die "--series-id must differ from $BUNDLED_SERIES_ID when --include-bundled-course is set (use for example ${BUNDLED_SERIES_ID}-remote)."
fi

# ---------------------------------------------------------------------------
# Locate and check the sources
# ---------------------------------------------------------------------------

for required in \
  plugin.json mcp_config.json README.md install.sh assets/logo.svg rules/AGENTS.md \
  "$SIDECAR_REL/sidecar.json" "$SIDECAR_REL/package.json" "$SIDECAR_REL/main.mjs" \
  "$SIDECAR_REL/catalog/catalog.json"; do
  [ -f "$SCRIPT_DIR/$required" ] || die "incomplete source tree: missing $required"
done
for required in skills "$SIDECAR_REL/lib" "$SIDECAR_REL/public" "$SIDECAR_REL/vendor"; do
  [ -d "$SCRIPT_DIR/$required" ] || die "incomplete source tree: missing $required/"
done
SOURCE_ROOT="$SCRIPT_DIR"
COURSE_SRC=""
MEDIA_SRC=""
if [ -f "$SCRIPT_DIR/$SIDECAR_REL/curriculum/course.json" ] && [ ! -L "$SCRIPT_DIR/$SIDECAR_REL/curriculum/course.json" ]; then
  COURSE_SRC="$SCRIPT_DIR/$SIDECAR_REL/curriculum"            # re-packaging a bundle with bundled course
  if [ -d "$SCRIPT_DIR/$SIDECAR_REL/media" ] && [ ! -L "$SCRIPT_DIR/$SIDECAR_REL/media" ]; then
    MEDIA_SRC="$SCRIPT_DIR/$SIDECAR_REL/media"
  fi
elif [ -f "$SCRIPT_DIR/../courses/$BUNDLED_SERIES_ID/course.json" ] && [ ! -L "$SCRIPT_DIR/../courses/$BUNDLED_SERIES_ID/course.json" ]; then
  COURSE_SRC="$(cd "$SCRIPT_DIR/../courses/$BUNDLED_SERIES_ID" && pwd -P)"  # source checkout
  SOURCE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
  if [ -d "$COURSE_SRC/media" ] && [ ! -L "$COURSE_SRC/media" ]; then
    MEDIA_SRC="$COURSE_SRC/media"
  fi
fi
if [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ] || [ -n "$SERIES_EXPORT" ]; then
  [ -n "$COURSE_SRC" ] || die "incomplete source tree for course export: missing ../courses/$BUNDLED_SERIES_ID/course.json (or $SIDECAR_REL/curriculum/course.json)"
  for required in course.json concept_graph.json; do
    [ -f "$COURSE_SRC/$required" ] || die "incomplete source tree for course export: missing $COURSE_SRC/$required"
  done
  [ -d "$COURSE_SRC/lectures" ] || die "incomplete source tree for course export: missing $COURSE_SRC/lectures/"
  [ -n "$MEDIA_SRC" ] && [ -d "$MEDIA_SRC" ] || die "incomplete source tree for course export: missing media/ for $BUNDLED_SERIES_ID"
fi
SKILL_NAMES="$(skill_names "$SCRIPT_DIR/skills")"
[ -n "$SKILL_NAMES" ] || die "incomplete source tree: no skills with SKILL.md found under skills/"
[ -f "$SCRIPT_DIR/skills/learning-tutor/SKILL.md" ] || die "incomplete source tree: missing skills/learning-tutor/SKILL.md"
SKILL_LIST="$(printf '%s' "$SKILL_NAMES" | tr '\n' ' ')"
SKILL_LIST="${SKILL_LIST% }"
MCP_SRC=""
if [ -f "$SCRIPT_DIR/mcp/server.mjs" ] && [ ! -L "$SCRIPT_DIR/mcp/server.mjs" ]; then
  MCP_SRC="$SCRIPT_DIR/mcp/server.mjs"
elif [ -f "$SCRIPT_DIR/../core/mcp/server.mjs" ] && [ ! -L "$SCRIPT_DIR/../core/mcp/server.mjs" ]; then
  MCP_SRC="$(cd "$SCRIPT_DIR/../core/mcp" && pwd -P)/server.mjs"
  SOURCE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
fi
if [ -n "$MCP_EXPORT" ] && [ -z "$MCP_SRC" ]; then
  die "--mcp-export requested, but core/mcp/server.mjs (or mcp/server.mjs) was not found"
fi

LABS_SRC=""
if [ -n "$(lab_names "$SCRIPT_DIR/labs")" ]; then
  LABS_SRC="$SCRIPT_DIR/labs"                               # re-packaging a bundle
elif [ -n "$(lab_names "$SCRIPT_DIR/../labs")" ]; then
  LABS_SRC="$(cd "$SCRIPT_DIR/../labs" && pwd -P)"          # source checkout
  SOURCE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
elif [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ] || [ -n "$SERIES_EXPORT" ]; then
  die "no JAX lab found (expected labs/lecture_NN next to or inside the plugin)"
fi
LAB_NAMES=""
LAB_LIST=""
if [ -n "$LABS_SRC" ]; then
  LAB_NAMES="$(lab_names "$LABS_SRC")"
  LAB_LIST="$(printf '%s' "$LAB_NAMES" | tr '\n' ' ')"
  LAB_LIST="${LAB_LIST% }"
fi
NANOLM_SRC=""
if [ -d "$SCRIPT_DIR/../nanolm" ] && [ ! -L "$SCRIPT_DIR/../nanolm" ]; then
  NANOLM_SRC="$(cd "$SCRIPT_DIR/../nanolm" && pwd -P)"
  SOURCE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
elif [ -d "$SCRIPT_DIR/nanolm" ] && [ ! -L "$SCRIPT_DIR/nanolm" ]; then
  NANOLM_SRC="$(cd "$SCRIPT_DIR/nanolm" && pwd -P)"
fi

# The parent course catalog: a stand-alone repository kept next to the plugin
# in a source checkout, or inside an unpacked bundle. The sidecar ships a
# snapshot of its catalog.json, which must be the same bytes.
readonly CATALOG_SNAPSHOT="$SCRIPT_DIR/$SIDECAR_REL/catalog/catalog.json"
CATALOG_SRC=""
if [ -f "$SCRIPT_DIR/catalog_repo/catalog.json" ]; then
  CATALOG_SRC="$SCRIPT_DIR/catalog_repo"                      # re-packaging a bundle
elif [ -f "$SCRIPT_DIR/../catalog_repo/catalog.json" ]; then
  CATALOG_SRC="$(cd "$SCRIPT_DIR/../catalog_repo" && pwd -P)"   # source checkout
  SOURCE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
fi
if [ -n "$CATALOG_SRC" ] && ! cmp -s "$CATALOG_SRC/catalog.json" "$CATALOG_SNAPSHOT"; then
  die "the bundled catalog snapshot is out of date: copy $CATALOG_SRC/catalog.json to $SIDECAR_REL/catalog/catalog.json"
fi

# copy_catalog_repo <destination>: the parent catalog as a fixed allowlist.
copy_catalog_repo() {
  mkdir -p "$1/schemas"
  if [ -n "$CATALOG_SRC" ]; then
    cp "$CATALOG_SRC/catalog.json" "$1/catalog.json"
    if [ -f "$CATALOG_SRC/README.md" ] && [ ! -L "$CATALOG_SRC/README.md" ]; then cp "$CATALOG_SRC/README.md" "$1/README.md"; fi
    if [ -f "$CATALOG_SRC/schemas/catalog.schema.json" ] && [ ! -L "$CATALOG_SRC/schemas/catalog.schema.json" ]; then
      cp "$CATALOG_SRC/schemas/catalog.schema.json" "$1/schemas/catalog.schema.json"
    fi
  else
    cp "$CATALOG_SNAPSHOT" "$1/catalog.json"
  fi
  rmdir "$1/schemas" 2>/dev/null || true
  if [ ! -f "$1/README.md" ]; then
    cat > "$1/README.md" <<'EOF'
# Learning Studio course catalog

The parent catalog for the Learning Studio plugin: one `catalog.json` that
lists the available course series, each with an excerpt and a preview of its
concept graph. It holds no course content and no learner data. Every course
lives in its own Git repository, which learners mount as a submodule.

Publish this directory in its own repository, then paste the plain `https://`
address of the raw `catalog.json` into **Explore > Course Catalog > Catalog
source > Connect Remote Catalog** in Learning Studio.
EOF
  fi
}

VERSION="$(json_string_field "$SCRIPT_DIR/$SIDECAR_REL/package.json" version)"
[ -n "$VERSION" ] || die "could not read the version from $SIDECAR_REL/package.json"
if ! printf '%s' "$VERSION" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._+-]*$'; then
  die "unexpected version string in package.json"
fi

OUT="$(physical_path "$OUT")"
if is_inside "$OUT" "$SOURCE_ROOT"; then
  die "--out must be outside the source tree ($SOURCE_ROOT)"
fi
if [ -n "$SERIES_EXPORT" ]; then
  SERIES_EXPORT="$(physical_path "$SERIES_EXPORT")"
  if is_inside "$SERIES_EXPORT" "$SOURCE_ROOT"; then
    die "--series-export must be outside the source tree ($SOURCE_ROOT)"
  fi
  if [ -e "$SERIES_EXPORT" ] && { [ ! -d "$SERIES_EXPORT" ] || ! dir_is_empty "$SERIES_EXPORT"; }; then
    die "--series-export target must be missing or an empty directory: $SERIES_EXPORT"
  fi
  if [ "$MAKE_TARBALL" -eq 1 ] && { is_inside "$SERIES_EXPORT" "$OUT" || is_inside "$OUT" "$SERIES_EXPORT"; }; then
    die "--series-export and --out must be separate directories"
  fi
fi
if [ -n "$CATALOG_EXPORT" ]; then
  CATALOG_EXPORT="$(physical_path "$CATALOG_EXPORT")"
  if is_inside "$CATALOG_EXPORT" "$SOURCE_ROOT"; then
    die "--catalog-export must be outside the source tree ($SOURCE_ROOT)"
  fi
  if [ -e "$CATALOG_EXPORT" ] && { [ ! -d "$CATALOG_EXPORT" ] || ! dir_is_empty "$CATALOG_EXPORT"; }; then
    die "--catalog-export target must be missing or an empty directory: $CATALOG_EXPORT"
  fi
  if [ "$MAKE_TARBALL" -eq 1 ] && { is_inside "$CATALOG_EXPORT" "$OUT" || is_inside "$OUT" "$CATALOG_EXPORT"; }; then
    die "--catalog-export and --out must be separate directories"
  fi
  if [ -n "$SERIES_EXPORT" ] && { is_inside "$CATALOG_EXPORT" "$SERIES_EXPORT" || is_inside "$SERIES_EXPORT" "$CATALOG_EXPORT"; }; then
    die "--catalog-export and --series-export must be separate directories"
  fi
fi
if [ -n "$MCP_EXPORT" ]; then
  MCP_EXPORT="$(physical_path "$MCP_EXPORT")"
  if is_inside "$MCP_EXPORT" "$SOURCE_ROOT"; then
    die "--mcp-export must be outside the source tree ($SOURCE_ROOT)"
  fi
  if [ -e "$MCP_EXPORT" ] && { [ ! -d "$MCP_EXPORT" ] || ! dir_is_empty "$MCP_EXPORT"; }; then
    die "--mcp-export target must be missing or an empty directory: $MCP_EXPORT"
  fi
  if [ "$MAKE_TARBALL" -eq 1 ] && { is_inside "$MCP_EXPORT" "$OUT" || is_inside "$OUT" "$MCP_EXPORT"; }; then
    die "--mcp-export and --out must be separate directories"
  fi
  if [ -n "$SERIES_EXPORT" ] && { is_inside "$MCP_EXPORT" "$SERIES_EXPORT" || is_inside "$SERIES_EXPORT" "$MCP_EXPORT"; }; then
    die "--mcp-export and --series-export must be separate directories"
  fi
  if [ -n "$CATALOG_EXPORT" ] && { is_inside "$MCP_EXPORT" "$CATALOG_EXPORT" || is_inside "$CATALOG_EXPORT" "$MCP_EXPORT"; }; then
    die "--mcp-export and --catalog-export must be separate directories"
  fi
fi

EPOCH="${SOURCE_DATE_EPOCH:-$DEFAULT_EPOCH}"
case "$EPOCH" in
  ''|*[!0-9]*) die "SOURCE_DATE_EPOCH must be a whole number of seconds" ;;
esac

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/learning-studio-pkg.XXXXXX")"

# ---------------------------------------------------------------------------
# Portable bundle
# ---------------------------------------------------------------------------

if [ "$MAKE_TARBALL" -eq 1 ]; then
  ROOT="$STAGE/$PLUGIN_NAME"
  mkdir -p "$ROOT/$SIDECAR_REL"
  cp "$SCRIPT_DIR/plugin.json" "$SCRIPT_DIR/mcp_config.json" "$SCRIPT_DIR/README.md" "$SCRIPT_DIR/install.sh" "$ROOT/"
  cp "${BASH_SOURCE[0]}" "$ROOT/package_portable.sh"
  # The portable README carries no host-specific section: drop the block
  # between the host-internal markers (works with GNU and BSD sed).
  sed -i.bak '/<!-- host-internal:start/,/<!-- host-internal:end -->/d' "$ROOT/README.md"
  rm -f "$ROOT/README.md.bak"
  cp -R "$SCRIPT_DIR/assets" "$SCRIPT_DIR/rules" "$ROOT/"
  copy_skills "$ROOT/skills"
  if [ -n "$MCP_SRC" ]; then
    mkdir -p "$ROOT/mcp"
    cp "$MCP_SRC" "$ROOT/mcp/server.mjs"
  fi
  cp "$SCRIPT_DIR/$SIDECAR_REL/sidecar.json" "$SCRIPT_DIR/$SIDECAR_REL/package.json" \
    "$SCRIPT_DIR/$SIDECAR_REL/main.mjs" "$ROOT/$SIDECAR_REL/"
  for part in lib public catalog vendor test; do
    if [ -d "$SCRIPT_DIR/$SIDECAR_REL/$part" ]; then
      cp -R "$SCRIPT_DIR/$SIDECAR_REL/$part" "$ROOT/$SIDECAR_REL/$part"
    fi
  done
  if [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ]; then
    copy_course_curriculum "$COURSE_SRC" "$ROOT/$SIDECAR_REL/curriculum"
    cp -R "$MEDIA_SRC" "$ROOT/$SIDECAR_REL/media"
  fi
  if [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ] && [ -n "$LAB_NAMES" ]; then
    copy_labs "$ROOT/labs"
  fi
  # The parent catalog travels with the bundle so it can be published from it.
  copy_catalog_repo "$ROOT/catalog_repo"
  scrub_tree "$ROOT"
  chmod 755 "$ROOT/install.sh" "$ROOT/package_portable.sh"
  audit_portable_tree "$ROOT" "portable bundle"

  # Integrity list of every file in the bundle (transfer corruption check).
  if sha256_of "$ROOT/plugin.json" >/dev/null 2>&1; then
    (
      cd "$ROOT"
      find . -type f ! -path './MANIFEST.sha256' | LC_ALL=C sort | while IFS= read -r f; do
        printf '%s  %s\n' "$(sha256_of "$f")" "${f#./}"
      done
    ) > "$STAGE/MANIFEST.sha256"
    mv "$STAGE/MANIFEST.sha256" "$ROOT/MANIFEST.sha256"
    chmod 644 "$ROOT/MANIFEST.sha256"
  else
    die "no SHA-256 tool found; cannot write MANIFEST.sha256 for portable bundle"
  fi

  FILE_COUNT="$(find "$ROOT" -type f | wc -l | tr -d '[:space:]')"
  mkdir -p "$OUT"
  TARBALL="$OUT/${PLUGIN_NAME}-portable-${VERSION}.tar.gz"
  PARTIAL="$STAGE/bundle.tar.gz"

  deterministic=0
  if tar --version 2>/dev/null | head -n 1 | grep -q 'GNU tar'; then
    if tar --sort=name --mtime="@$EPOCH" --owner=0 --group=0 --numeric-owner \
        -C "$STAGE" -cf - "$PLUGIN_NAME" 2>/dev/null | gzip -n -9 > "$PARTIAL"; then
      deterministic=1
    fi
  fi
  if [ "$deterministic" -eq 0 ]; then
    # BSD tar or an old GNU tar: still a valid archive, just not byte-reproducible.
    COPYFILE_DISABLE=1 tar -C "$STAGE" -cf - "$PLUGIN_NAME" | gzip -n -9 > "$PARTIAL"
  fi
  mv "$PARTIAL" "$TARBALL"

  SIZE_BYTES="$(wc -c < "$TARBALL" | tr -d '[:space:]')"
  SIZE_MIB="$(awk -v b="$SIZE_BYTES" 'BEGIN { printf "%.1f", b / 1048576 }')"
  info "Portable bundle"
  info "  file    : $TARBALL"
  info "  version : $VERSION"
  info "  skills  : $SKILL_LIST"
  if [ -n "$MCP_SRC" ]; then info "  mcp     : included (mcp/server.mjs)"; fi
  if [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ]; then
    info "  course  : bundled ($BUNDLED_SERIES_ID)"
    info "  labs    : $LAB_LIST"
  else
    info "  course  : none (repo-first — mount courses from Git or create your own)"
  fi
  info "  audit   : no host-internal names or paths in $FILE_COUNT files"
  info "  files   : $FILE_COUNT"
  info "  size    : $SIZE_BYTES bytes ($SIZE_MIB MiB)"
  if DIGEST="$(sha256_of "$TARBALL")"; then
    printf '%s  %s\n' "$DIGEST" "$(basename "$TARBALL")" > "$TARBALL.sha256"
    info "  sha256  : $DIGEST"
  else
    warn "no SHA-256 tool found; checksum not computed"
  fi
  if [ "$deterministic" -eq 1 ]; then
    info "  archive : reproducible (sorted names, fixed owner, mtime @$EPOCH)"
  else
    info "  archive : not byte-reproducible (needs GNU tar 1.28 or newer)"
  fi
  info ""
  info "Install anywhere:"
  info "  tar -xzf $(basename "$TARBALL")"
  info "  bash $PLUGIN_NAME/install.sh"
fi

# ---------------------------------------------------------------------------
# Course series export
# ---------------------------------------------------------------------------

if [ -n "$SERIES_EXPORT" ]; then
  SERIES="$STAGE/series"
  CUR="$COURSE_SRC"
  mkdir -p "$SERIES/labs"
  cp "$CUR/course.json" "$CUR/concept_graph.json" "$SERIES/"
  # The published list of every source the course cites, when the course has one.
  SOURCE_CATALOG_LINE=""
  if [ -f "$CUR/source_catalog.json" ] && [ ! -L "$CUR/source_catalog.json" ]; then
    cp "$CUR/source_catalog.json" "$SERIES/"
    SOURCE_CATALOG_LINE=$'\nsource_catalog.json    every paper, video and document the lectures cite, with its URL'
  fi
  if [ -f "$CUR/COPYRIGHT.md" ] && [ ! -L "$CUR/COPYRIGHT.md" ]; then
    cp "$CUR/COPYRIGHT.md" "$SERIES/COPYRIGHT.md"
  fi
  for part in lectures schemas examples; do
    if [ -d "$CUR/$part" ]; then cp -R "$CUR/$part" "$SERIES/$part"; fi
  done
  cp -R "$MEDIA_SRC" "$SERIES/media"
  copy_labs "$SERIES/labs"
  NANOLM_LINE=""
  if [ -n "$NANOLM_SRC" ]; then
    copy_nanolm "$NANOLM_SRC" "$SERIES/nanolm"
    NANOLM_LINE=$'\nnanolm/                runnable integrated JAX language-model package & checkpoint tests'
  fi
  scrub_tree "$SERIES"
  LECTURE_COUNT="$(find "$SERIES/lectures" -maxdepth 1 -type f -name 'L[0-9][0-9].json' | wc -l | tr -d '[:space:]')"

  COURSE_TITLE="$(json_string_field "$CUR/course.json" title)"
  COURSE_ID="$(json_string_field "$CUR/course.json" course_id)"
  COURSE_VERSION="$(json_string_field "$CUR/course.json" version)"
  cat > "$SERIES/README.md" <<EOF
# ${COURSE_TITLE:-Course series}

Course series for the Learning Studio plugin, suggested mount slug
\`$SERIES_ID\` (course id \`${COURSE_ID:-unknown}\`, version
\`${COURSE_VERSION:-unknown}\`).

This directory is one self-contained course. It holds content only: no learner
data, no executable hooks and no plugin code. Learning Studio mounts it
read-only as a Git submodule of the learner's private repository and keeps all
personal progress, gaps and lecture overlays outside it, so pulling a new
version of the course never touches a learner's history.

## Layout

\`\`\`text
course.json            course index, phases and gap policy
concept_graph.json     prerequisite concept graph with bridges and check questions${SOURCE_CATALOG_LINE}
lectures/              $LECTURE_COUNT fully authored lectures (LNN.json), one file each
schemas/               JSON Schemas for the files above and for learner records
examples/              synthetic examples and gap-engine conformance vectors
media/                 small bundled animations and diagrams (lecture_NN/...)
labs/                  runnable JAX labs (starters, reference solutions, tests):
                       $LAB_LIST${NANOLM_LINE}
\`\`\`

File references inside the course are relative to this directory, for example
\`media/lecture_01/...\` and \`labs/lecture_01/exercises.py\`.

An exercise is either \`"starter_status": "bundled_runnable"\` (its starter and
test files are in \`labs/lecture_NN/\` here) or \`"starter_status": "guided_spec"\`
(no files ship; the learner implements the listed functions in their own
workspace and checks the stated expected result themselves). Only the labs
listed above are runnable; every other exercise is a guided spec.

## Publish

\`\`\`shell
git init -b main
git add .
git commit -m "Course series $SERIES_ID ${COURSE_VERSION:-}"
git remote add origin https://<your-git-host>/<owner>/$SERIES_ID.git
git push -u origin main
\`\`\`

Any ordinary Git host works. Publish every commit that learners may have
pinned; do not rewrite history.

## Use

In Learning Studio open **Settings > Repositories & Sync** (or click **Mount
from Git URL…** in **Explore**), enter the series slug \`$SERIES_ID\` and the
repository's \`https://\` URL, and choose **Add course**. Learning Studio adds
it as a submodule under \`courses/$SERIES_ID\`, validates it and switches to
it. **Update** later moves the pin to the newest commit.

## Edit

Keep ids stable (\`L01\`, \`L01.S09\`, \`math.jacobian\`, ...): learner overlays
refer to them. Change a lecture's \`version\` when its segments change. Text is
Markdown with Unicode math, without LaTeX or HTML. Media must stay small and
be referenced from a lecture's \`media[]\` list to be served.
EOF
  cat > "$SERIES/.gitignore" <<'EOF'
__pycache__/
*.pyc
.pytest_cache/
.venv/
.DS_Store
EOF
  chmod 644 "$SERIES/README.md" "$SERIES/.gitignore"
  audit_portable_tree "$SERIES" "course series export"

  mkdir -p "$(dirname "$SERIES_EXPORT")"
  if [ -d "$SERIES_EXPORT" ]; then rmdir "$SERIES_EXPORT"; fi
  mv "$SERIES" "$SERIES_EXPORT"
  SERIES_FILES="$(find "$SERIES_EXPORT" -type f | wc -l | tr -d '[:space:]')"
  if [ "$MAKE_TARBALL" -eq 1 ]; then info ""; fi
  info "Course series"
  info "  directory : $SERIES_EXPORT"
  info "  series id : $SERIES_ID"
  info "  files     : $SERIES_FILES"
  info ""
  info "Next: cd \"$SERIES_EXPORT\" && git init -b main && git add . && git commit -m \"Course series $SERIES_ID\""
fi

# ---------------------------------------------------------------------------
# Parent course catalog export
# ---------------------------------------------------------------------------

if [ -n "$CATALOG_EXPORT" ]; then
  CATALOG="$STAGE/catalog"
  copy_catalog_repo "$CATALOG"
  scrub_tree "$CATALOG"
  cat > "$CATALOG/.gitignore" <<'EOF'
.DS_Store
*.tmp
EOF
  chmod 644 "$CATALOG/.gitignore"
  audit_portable_tree "$CATALOG" "catalog export"

  mkdir -p "$(dirname "$CATALOG_EXPORT")"
  if [ -d "$CATALOG_EXPORT" ]; then rmdir "$CATALOG_EXPORT"; fi
  mv "$CATALOG" "$CATALOG_EXPORT"
  CATALOG_FILES="$(find "$CATALOG_EXPORT" -type f | wc -l | tr -d '[:space:]')"
  CATALOG_ID="$(json_string_field "$CATALOG_EXPORT/catalog.json" catalog_id)"
  if [ "$MAKE_TARBALL" -eq 1 ] || [ -n "$SERIES_EXPORT" ]; then info ""; fi
  info "Parent course catalog"
  info "  directory  : $CATALOG_EXPORT"
  info "  catalog id : ${CATALOG_ID:-unknown}"
  info "  files      : $CATALOG_FILES"
  if DIGEST="$(sha256_of "$CATALOG_EXPORT/catalog.json")"; then
    info "  sha256     : $DIGEST  catalog.json"
  fi
  info ""
  info "Next: cd \"$CATALOG_EXPORT\" && git init -b main && git add . && git commit -m \"Course catalog\""
  info "Then push it to its own repository and paste the https:// address of the raw"
  info "catalog.json into Explore > Course Catalog > Catalog source in Learning Studio."
fi

# ---------------------------------------------------------------------------
# Standalone MCP server export
# ---------------------------------------------------------------------------

if [ -n "$MCP_EXPORT" ]; then
  MCP_DIR="$STAGE/mcp_export"
  mkdir -p "$MCP_DIR/mcp" "$MCP_DIR/engine"
  cp "$MCP_SRC" "$MCP_DIR/mcp/server.mjs"
  cp "$SCRIPT_DIR/$SIDECAR_REL/package.json" "$SCRIPT_DIR/$SIDECAR_REL/main.mjs" "$MCP_DIR/engine/"
  for part in lib public catalog vendor; do
    if [ -d "$SCRIPT_DIR/$SIDECAR_REL/$part" ]; then
      cp -R "$SCRIPT_DIR/$SIDECAR_REL/$part" "$MCP_DIR/engine/$part"
    fi
  done
  if [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ]; then
    copy_course_curriculum "$COURSE_SRC" "$MCP_DIR/engine/curriculum"
    cp -R "$MEDIA_SRC" "$MCP_DIR/engine/media"
  fi
  copy_skills "$MCP_DIR/skills"
  if [ "$INCLUDE_BUNDLED_COURSE" -eq 1 ] && [ -n "$LAB_NAMES" ]; then
    copy_labs "$MCP_DIR/labs"
  fi
  cat > "$MCP_DIR/README.md" <<'EOF'
# Learning Studio MCP Server

Self-contained zero-dependency Node.js stdio Model Context Protocol (MCP
2024-11-05) server for Learning Studio.

## Run

```shell
node mcp/server.mjs --data-dir "$HOME/.learning-studio"
```

## Example MCP client config

```json
{
  "mcpServers": {
    "learning-studio": {
      "command": "node",
      "args": ["/path/to/learning-studio-mcp/mcp/server.mjs"]
    }
  }
}
```
EOF
  scrub_tree "$MCP_DIR"
  audit_portable_tree "$MCP_DIR" "MCP server export"
  mkdir -p "$(dirname "$MCP_EXPORT")"
  if [ -d "$MCP_EXPORT" ]; then rmdir "$MCP_EXPORT"; fi
  mv "$MCP_DIR" "$MCP_EXPORT"
  MCP_FILES="$(find "$MCP_EXPORT" -type f | wc -l | tr -d '[:space:]')"
  if [ "$MAKE_TARBALL" -eq 1 ] || [ -n "$SERIES_EXPORT" ] || [ -n "$CATALOG_EXPORT" ]; then info ""; fi
  info "MCP server export"
  info "  directory : $MCP_EXPORT"
  info "  skills    : $SKILL_LIST"
  info "  files     : $MCP_FILES"
  info "  entry     : node \"$MCP_EXPORT/mcp/server.mjs\""
fi
