#!/usr/bin/env bash
#
# The pinned copy of learning-studio-core that the plugin ships: the built
# WebAssembly package, prompts/teacher.md and skills/nudge. COMMIT names the
# core commit; SHA256SUMS pins every file.
#
#   bash scripts/vendor_core.sh            check the copy (no network, no core needed)
#   bash scripts/vendor_core.sh COMMIT     rebuild it from that commit of the core
#
# The core's checkout is $LEARNING_STUDIO_CORE (default ../learning-studio-core).
# Rebuilding needs its build tools; see tools/build-wasm.sh there.

set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd -P)"
core="${LEARNING_STUDIO_CORE:-$repo/../learning-studio-core}"
vendor="$repo/plugin/sidecars/learning_studio/vendor/core"
vectors="$repo/plugin/sidecars/learning_studio/test/fixtures/core_vectors"

# Copies of vendored files that live among the plugin's skills: vendored, shipped.
copies() {
  printf '%s\n' \
    teacher.md skills/learning-companion/teacher.md \
    skills/nudge/SKILL.md skills/nudge/SKILL.md
}

if [ $# -eq 1 ]; then
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  commit="$(git -C "$core" rev-parse --verify "$1^{commit}")"
  git -C "$core" archive "$commit" | tar -x -C "$work"
  "$work/tools/build-wasm.sh"
  rm -rf "$vendor" "$vectors"
  mkdir -p "$vendor/skills/nudge" "$vectors/teaching"
  cp "$work"/pkg/node/* "$work/LICENSE" "$work/prompts/teacher.md" "$vendor/"
  cp "$work/skills/nudge/SKILL.md" "$vendor/skills/nudge/"
  cp "$work"/vectors/*.json "$vectors/"
  cp "$work"/vectors/teaching/*.json "$vectors/teaching/"
  printf '%s\n' "$commit" > "$vendor/COMMIT"
  (cd "$vendor" && find . -type f ! -name SHA256SUMS | LC_ALL=C sort | xargs sha256sum > SHA256SUMS)
  copies | while read -r from && read -r to; do
    for root in "$repo" "$repo/plugin"; do cp "$vendor/$from" "$root/$to"; done
  done
fi

cd "$vendor"
sha256sum --check --quiet SHA256SUMS
listed="$(sed 's/^[0-9a-f]*  //' SHA256SUMS)"
[ "$(find . -type f ! -name SHA256SUMS | LC_ALL=C sort)" = "$listed" ] || {
  echo "error: vendor/core holds files that SHA256SUMS does not pin" >&2
  exit 1
}
copies | while read -r from && read -r to; do
  for root in "$repo" "$repo/plugin"; do
    cmp -s "$vendor/$from" "$root/$to" || { echo "error: ${root#"$repo"/}/$to differs from the core's" >&2; exit 1; }
  done
done
commit="$(cat COMMIT)"
if git -C "$core" cat-file -e "$commit^{commit}" 2>/dev/null; then
  for file in teacher.md:prompts/teacher.md skills/nudge/SKILL.md:skills/nudge/SKILL.md; do
    git -C "$core" show "$commit:${file#*:}" | cmp -s - "${file%:*}" ||
      { echo "error: ${file%:*} is not the core's at $commit" >&2; exit 1; }
  done
fi
echo "core $commit: ok"
