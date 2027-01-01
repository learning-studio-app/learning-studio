#!/usr/bin/env bash
#
# Builds clean, self-contained, leak-audited distribution bundles for
# Learning Studio across supported agent/editor platforms.
#
# Usage:
#   bash scripts/build_platforms.sh --out DIR [--target TARGET]
#
# Targets:
#   all (default), antigravity, claude-code, vscode, zed, chatgpt-codex
#
# No network access. Output must be outside the repository root.

set -euo pipefail

readonly ALL_TARGETS="antigravity claude-code vscode zed chatgpt-codex"
readonly LAB_FILES="README.md exercises.py lab_test.py requirements.txt solutions.py"
# Written into every target bundle directory; only directories carrying this
# marker (or empty directories) are ever replaced.
readonly BUNDLE_MARKER=".learning-studio-platform-bundle"
# Assembled from pieces so this script never matches its own leak audit.
readonly LEAK_PATTERN="jet""ski|goo""gle3|cloud""top|anuj""jamwal|corp\\.goo""gle\\.com|blaze-for-""agents|(^|[^a-zA-Z0-9._-])/goo""gle/|(^|[^a-zA-Z0-9_/])g""o/[a-z0-9][a-z0-9_-]+|\\bast""ra\\b"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
readonly SCRIPT_DIR REPO_ROOT

readonly PLUGIN_DIR="$REPO_ROOT/plugin"
readonly SIDECAR_DIR="$PLUGIN_DIR/sidecars/learning_studio"
readonly COURSE_DIR="$REPO_ROOT/courses/llm-research-engineer-2027"
readonly MCP_SERVER="$REPO_ROOT/core/mcp/server.mjs"
readonly PLATFORMS_DIR="$REPO_ROOT/platforms"
readonly LABS_DIR="$REPO_ROOT/labs"
readonly CATALOG_REPO_DIR="$REPO_ROOT/catalog_repo"

OUT=""
TARGET="all"
INCLUDE_COURSE=0
NO_MEDIA_FLAG=0
NO_LABS_FLAG=0
INCLUDE_MEDIA=0
INCLUDE_LABS=0
STAGE=""

info() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Build self-contained, leak-audited Learning Studio platform bundles.

Usage:
  bash scripts/build_platforms.sh --out DIR [options]

Options:
  --out DIR        Output directory (must be outside the repository root).
                   Bundles are written to DIR/<target>/.
  --target TARGET  One of: all (default), antigravity, claude-code, vscode,
                   zed, chatgpt-codex.
  --include-course Embed curriculum/, media/, and labs/ inside each bundle for
                   offline demos (by default bundles are course-free and mount
                   courses from their Git repositories).
  --no-media       Omit bundled media/ animations and diagrams (with --include-course).
  --no-labs        Omit bundled labs/ starter/test folders (with --include-course).
  -h, --help       Show this help.
EOF
}

abspath() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}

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

is_inside() {
  [ "$1" = "$2" ] && return 0
  case "$1/" in
    "$2"/*) return 0 ;;
    *) return 1 ;;
  esac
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

write_manifest() {
  local dir="$1"
  sha256_of "$dir/plugin.json" >/dev/null 2>&1 || die "no SHA-256 tool found; cannot write MANIFEST.sha256"
  (
    cd "$dir"
    find . -type f ! -path './MANIFEST.sha256' | LC_ALL=C sort | while IFS= read -r f; do
      printf '%s  %s\n' "$(sha256_of "$f")" "${f#./}"
    done
  ) > "$STAGE/MANIFEST.sha256"
  mv "$STAGE/MANIFEST.sha256" "$dir/MANIFEST.sha256"
  chmod 644 "$dir/MANIFEST.sha256"
}

skill_names() {
  local d
  for d in "$1"/*; do
    if [ -d "$d" ] && [ ! -L "$d" ] && [ -f "$d/SKILL.md" ] && [ ! -L "$d/SKILL.md" ]; then
      basename "$d"
    fi
  done | LC_ALL=C sort
}

lab_names() {
  local d
  for d in "$1"/lecture_[0-9][0-9]; do
    if [ -d "$d" ] && [ ! -L "$d" ]; then basename "$d"; fi
  done | LC_ALL=C sort
}

copy_skills() {
  local dest="$1" skill
  mkdir -p "$dest"
  for skill in $SKILL_NAMES; do
    cp -R "$SKILLS_SRC/$skill" "$dest/$skill"
  done
}

copy_labs() {
  local dest="$1" lab f
  if [ "$INCLUDE_LABS" -eq 0 ] || [ -z "$LAB_NAMES" ]; then return 0; fi
  mkdir -p "$dest"
  for lab in $LAB_NAMES; do
    mkdir -p "$dest/$lab"
    for f in $LAB_FILES; do
      if [ -f "$LABS_DIR/$lab/$f" ] && [ ! -L "$LABS_DIR/$lab/$f" ]; then
        cp "$LABS_DIR/$lab/$f" "$dest/$lab/$f"
      fi
    done
  done
}

copy_catalog_repo() {
  local dest="$1"
  mkdir -p "$dest"
  if [ -f "$CATALOG_REPO_DIR/catalog.json" ] && [ ! -L "$CATALOG_REPO_DIR/catalog.json" ]; then
    cp "$CATALOG_REPO_DIR/catalog.json" "$dest/catalog.json"
    if [ -f "$CATALOG_REPO_DIR/README.md" ] && [ ! -L "$CATALOG_REPO_DIR/README.md" ]; then
      cp "$CATALOG_REPO_DIR/README.md" "$dest/README.md"
    fi
    if [ -f "$CATALOG_REPO_DIR/schemas/catalog.schema.json" ] && [ ! -L "$CATALOG_REPO_DIR/schemas/catalog.schema.json" ]; then
      mkdir -p "$dest/schemas"
      cp "$CATALOG_REPO_DIR/schemas/catalog.schema.json" "$dest/schemas/catalog.schema.json"
    fi
  elif [ -f "$SIDECAR_DIR/catalog/catalog.json" ]; then
    cp "$SIDECAR_DIR/catalog/catalog.json" "$dest/catalog.json"
  fi
}

scrub_tree() {
  local dir="$1"
  find "$dir" -type d \( -name '__pycache__' -o -name '.pytest_cache' -o -name 'node_modules' -o -name '.git' -o -name 'target' \) -prune -exec rm -rf {} +
  find "$dir" -type f \( -name 'BUILD' -o -name 'BUILD.bazel' -o -name '*.pyc' -o -name '*.tmp' -o -name '.DS_Store' -o -name 'install_info.json' \) -exec rm -f {} +
  if [ -n "$(find "$dir" -type l -print | head -n 1)" ]; then
    die "staged bundle $dir contains symbolic links, which are not packaged"
  fi
  find "$dir" -type d -exec chmod 755 {} +
  find "$dir" -type f -exec chmod 644 {} +
}

audit_bundle() {
  local dir="$1" label="$2" hits
  hits="$(cd "$dir" && LC_ALL=C grep -rIinE -- "$LEAK_PATTERN" . 2>/dev/null | cut -c1-200 | head -n 40 || true)"
  if [ -n "$hits" ]; then
    printf 'error: [%s] bundle contains disallowed internal names or paths:\n' "$label" >&2
    printf '%s\n' "$hits" | sed 's/^/  /' >&2
    die "leak audit failed for target '$label'"
  fi
  hits="$(cd "$dir" && find . -print | LC_ALL=C grep -iE -- "$LEAK_PATTERN" | head -n 20 || true)"
  if [ -n "$hits" ]; then
    printf 'error: [%s] bundle has disallowed internal file names:\n%s\n' "$label" "$hits" >&2
    die "leak audit failed for target '$label'"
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
    --target) [ $# -ge 2 ] || die "--target needs a value"; TARGET="$2"; shift 2 ;;
    --target=*) TARGET="${1#--target=}"; shift ;;
    --include-course) INCLUDE_COURSE=1; shift ;;
    --no-media) NO_MEDIA_FLAG=1; shift ;;
    --no-labs) NO_LABS_FLAG=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

if [ "$INCLUDE_COURSE" -eq 1 ]; then
  if [ "$NO_MEDIA_FLAG" -eq 0 ]; then INCLUDE_MEDIA=1; fi
  if [ "$NO_LABS_FLAG" -eq 0 ]; then INCLUDE_LABS=1; fi
fi

[ -n "$OUT" ] || { usage >&2; die "--out is required"; }
case "$TARGET" in
  all) TARGETS="$ALL_TARGETS" ;;
  antigravity|claude-code|vscode|zed|chatgpt-codex) TARGETS="$TARGET" ;;
  *) die "unknown --target '$TARGET' (expected: all, $ALL_TARGETS)" ;;
esac

OUT="$(physical_path "$OUT")"
if is_inside "$OUT" "$REPO_ROOT"; then
  die "--out must be outside the repository root ($REPO_ROOT)"
fi

# Verify required shared sources.
for f in \
  "$MCP_SERVER" \
  "$PLUGIN_DIR/plugin.json" \
  "$PLUGIN_DIR/mcp_config.json" \
  "$PLUGIN_DIR/install.sh" \
  "$PLUGIN_DIR/package_portable.sh" \
  "$PLUGIN_DIR/README.md" \
  "$PLUGIN_DIR/assets/logo.svg" \
  "$PLUGIN_DIR/rules/AGENTS.md" \
  "$SIDECAR_DIR/sidecar.json" \
  "$SIDECAR_DIR/package.json" \
  "$SIDECAR_DIR/main.mjs"; do
  [ -f "$f" ] || die "missing required source file: $f"
done
for d in "$SIDECAR_DIR/lib" "$SIDECAR_DIR/public" "$SIDECAR_DIR/vendor"; do
  [ -d "$d" ] || die "missing required source directory: $d"
done
if [ "$INCLUDE_COURSE" -eq 1 ]; then
  for f in "$COURSE_DIR/course.json" "$COURSE_DIR/concept_graph.json"; do
    [ -f "$f" ] || die "missing required course file: $f"
  done
  for d in "$COURSE_DIR/lectures" "$COURSE_DIR/schemas"; do
    [ -d "$d" ] || die "missing required course directory: $d"
  done
fi

# Prefer canonical repo-root skills/, falling back to plugin/skills/.
if [ -d "$REPO_ROOT/skills" ] && [ -f "$REPO_ROOT/skills/learning-tutor/SKILL.md" ]; then
  SKILLS_SRC="$REPO_ROOT/skills"
elif [ -d "$PLUGIN_DIR/skills" ] && [ -f "$PLUGIN_DIR/skills/learning-tutor/SKILL.md" ]; then
  SKILLS_SRC="$PLUGIN_DIR/skills"
else
  die "missing skills/learning-tutor/SKILL.md under skills/ or plugin/skills/"
fi
SKILL_NAMES="$(skill_names "$SKILLS_SRC")"
[ -n "$SKILL_NAMES" ] || die "no skill directories with SKILL.md found in $SKILLS_SRC"
SKILL_COUNT=0
for s in $SKILL_NAMES; do SKILL_COUNT=$((SKILL_COUNT + 1)); done
SKILL_LIST="$(printf '%s' "$SKILL_NAMES" | tr '\n' ' ')"
SKILL_LIST="${SKILL_LIST% }"
if [ "$SKILL_COUNT" -lt 8 ]; then
  warn "found $SKILL_COUNT skill(s) in $SKILLS_SRC ($SKILL_LIST); expected 8 once all portable skills are present"
fi

LAB_NAMES=""
if [ -d "$LABS_DIR" ]; then
  LAB_NAMES="$(lab_names "$LABS_DIR")"
fi

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/learning-studio-platforms.XXXXXX")"

# Pre-stage the shared engine once into local storage so multi-target builds
# avoid re-reading large curriculum/media trees repeatedly across filesystems.
ENGINE_CACHE="$STAGE/_engine_cache"
mkdir -p "$ENGINE_CACHE"
cp "$SIDECAR_DIR/package.json" "$SIDECAR_DIR/main.mjs" "$ENGINE_CACHE/"
for part in lib public catalog vendor; do
  if [ -d "$SIDECAR_DIR/$part" ]; then
    cp -R "$SIDECAR_DIR/$part" "$ENGINE_CACHE/$part"
  fi
done
if [ "$INCLUDE_COURSE" -eq 1 ]; then
  mkdir -p "$ENGINE_CACHE/curriculum"
  for item in "$COURSE_DIR"/*; do
    [ -e "$item" ] || continue
    name="$(basename "$item")"
    case "$name" in
      media|labs|.git) continue ;;
    esac
    cp -R "$item" "$ENGINE_CACHE/curriculum/$name"
  done
  if [ "$INCLUDE_MEDIA" -eq 1 ] && [ -d "$COURSE_DIR/media" ]; then
    cp -R "$COURSE_DIR/media" "$ENGINE_CACHE/media"
  fi
fi
scrub_tree "$ENGINE_CACHE"

LABS_CACHE="$STAGE/_labs_cache"
if [ "$INCLUDE_COURSE" -eq 1 ] && [ "$INCLUDE_LABS" -eq 1 ] && [ -n "$LAB_NAMES" ]; then
  copy_labs "$LABS_CACHE"
  scrub_tree "$LABS_CACHE"
fi

SKILLS_CACHE="$STAGE/_skills_cache"
copy_skills "$SKILLS_CACHE"
scrub_tree "$SKILLS_CACHE"

install_engine() {
  local dest="$1"
  cp -R "$ENGINE_CACHE" "$dest"
}

install_labs() {
  local dest="$1"
  if [ -d "$LABS_CACHE" ]; then
    cp -R "$LABS_CACHE" "$dest"
  fi
}

install_skills() {
  local dest="$1"
  cp -R "$SKILLS_CACHE" "$dest"
}

install_mcp() {
  local dest="$1"
  mkdir -p "$dest"
  cp "$MCP_SERVER" "$dest/server.mjs"
}

build_antigravity() {
  local dir="$1"
  local sc="$dir/sidecars/learning_studio"
  mkdir -p "$dir/sidecars"
  cp "$PLUGIN_DIR/plugin.json" "$PLUGIN_DIR/mcp_config.json" "$PLUGIN_DIR/install.sh" "$PLUGIN_DIR/package_portable.sh" "$dir/"
  sed '/<!-- host-internal:start/,/<!-- host-internal:end -->/d' "$PLUGIN_DIR/README.md" > "$dir/README.md"
  cp -R "$PLUGIN_DIR/assets" "$PLUGIN_DIR/rules" "$dir/"
  install_skills "$dir/skills"
  install_mcp "$dir/mcp"
  install_engine "$sc"
  cp "$SIDECAR_DIR/sidecar.json" "$sc/sidecar.json"
  install_labs "$dir/labs"
  copy_catalog_repo "$dir/catalog_repo"
  scrub_tree "$dir"
  chmod 755 "$dir/install.sh" "$dir/package_portable.sh"
}

build_claude_code() {
  local dir="$1"
  local src="$PLATFORMS_DIR/claude-code"
  mkdir -p "$dir"
  cp -R "$src/.claude-plugin" "$src/commands" "$dir/"
  cp "$src/.mcp.json" "$src/README.md" "$dir/"
  install_skills "$dir/skills"
  install_mcp "$dir/mcp"
  install_engine "$dir/engine"
  install_labs "$dir/labs"
  scrub_tree "$dir"
}

build_vscode() {
  local dir="$1"
  local src="$PLATFORMS_DIR/vscode"
  mkdir -p "$dir/assets"
  cp "$src/package.json" "$src/README.md" "$dir/"
  cp -R "$src/src" "$dir/"
  cp "$PLUGIN_DIR/assets/logo.svg" "$dir/assets/logo.svg"
  install_skills "$dir/skills"
  install_mcp "$dir/mcp"
  install_engine "$dir/engine"
  install_labs "$dir/labs"
  scrub_tree "$dir"
}

build_zed() {
  local dir="$1"
  local src="$PLATFORMS_DIR/zed"
  mkdir -p "$dir"
  cp "$src/extension.toml" "$src/Cargo.toml" "$src/README.md" "$dir/"
  cp -R "$src/src" "$dir/"
  install_skills "$dir/skills"
  install_mcp "$dir/mcp"
  install_engine "$dir/engine"
  install_labs "$dir/labs"
  scrub_tree "$dir"
}

build_chatgpt_codex() {
  local dir="$1"
  local src="$PLATFORMS_DIR/chatgpt-codex"
  mkdir -p "$dir"
  cp -R "$src/.codex-plugin" "$dir/"
  cp "$src/.mcp.json" "$src/AGENTS.md" "$src/openapi.yaml" "$src/README.md" "$dir/"
  install_skills "$dir/skills"
  install_mcp "$dir/mcp"
  install_engine "$dir/engine"
  install_labs "$dir/labs"
  scrub_tree "$dir"
}

mkdir -p "$OUT"
info "Building Learning Studio platform bundles"
info "  out    : $OUT"
info "  skills : $SKILL_LIST ($SKILL_COUNT)"
info "  course : $([ "$INCLUDE_COURSE" -eq 1 ] && printf 'included' || printf 'omitted (repo-first)')"
info "  media  : $([ "$INCLUDE_MEDIA" -eq 1 ] && printf 'included' || printf 'omitted')"
info "  labs   : $([ "$INCLUDE_LABS" -eq 1 ] && printf 'included' || printf 'omitted')"

for t in $TARGETS; do
  staged="$STAGE/out_$t"
  case "$t" in
    antigravity) build_antigravity "$staged" ;;
    claude-code) build_claude_code "$staged" ;;
    vscode) build_vscode "$staged" ;;
    zed) build_zed "$staged" ;;
    chatgpt-codex) build_chatgpt_codex "$staged" ;;
  esac
  printf 'target=%s\n' "$t" > "$staged/$BUNDLE_MARKER"
  chmod 644 "$staged/$BUNDLE_MARKER"
  if [ "$t" = "antigravity" ]; then
    write_manifest "$staged"
  fi
  audit_bundle "$staged" "$t"
  dest="$OUT/$t"
  if [ -L "$dest" ] || { [ -e "$dest" ] && [ ! -d "$dest" ]; }; then
    die "$dest exists and is not a directory; refusing to overwrite"
  fi
  if [ -d "$dest" ] && [ -n "$(ls -A "$dest" 2>/dev/null)" ] && [ ! -f "$dest/$BUNDLE_MARKER" ]; then
    die "$dest is not empty and lacks $BUNDLE_MARKER; refusing to remove it"
  fi
  rm -rf "$dest"
  mv "$staged" "$dest"
  count="$(find "$dest" -type f | wc -l | tr -d '[:space:]')"
  info "  [ok] $t -> $dest ($count files, 0 internal leaks)"
done
