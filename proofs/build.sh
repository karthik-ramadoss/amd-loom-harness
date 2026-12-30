#!/usr/bin/env bash
# Build proofs/discover (check_cert) and proofs/tilelayout (check_tilelayout) with the pinned toolchain.
# Uses lean/lean.sh when present, else lake on PATH; never downloads or installs anything.
set -euo pipefail
ROOT=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
PIN=$(tr -d '[:space:]' < "$ROOT/discover/lean-toolchain"); VER=${PIN#*:v}

find_lean_sh() {
  if [[ -n "${LOOM_LEAN_SH+x}" ]]; then [[ -x "$LOOM_LEAN_SH" ]] && echo "$LOOM_LEAN_SH"; return; fi
  local d="$ROOT"
  while [[ "$d" != "/" ]]; do [[ -x "$d/lean/lean.sh" ]] && { echo "$d/lean/lean.sh"; return 0; }; d=$(dirname "$d"); done
  return 1
}

if LEAN_SH=$(find_lean_sh); then LAKE=("$LEAN_SH" lake); LEAN=("$LEAN_SH" lean)
elif command -v lake >/dev/null 2>&1 && command -v lean >/dev/null 2>&1; then LAKE=(lake); LEAN=(lean)
else echo "missing Lean toolchain: need lake and lean ($PIN) or lean/lean.sh (nothing downloaded)" >&2; exit 1; fi

GOT=$("${LEAN[@]}" --version 2>/dev/null | head -n 1 || true)
[[ "$GOT" == *"$VER"* ]] || { echo "wrong Lean toolchain: expected $PIN ($VER), found '${GOT:-none}' (nothing downloaded)" >&2; exit 1; }

for pkg in discover tilelayout; do (cd "$ROOT/$pkg" && "${LAKE[@]}" build); done
echo "built: $ROOT/discover/.lake/build/bin/check_cert"
echo "built: $ROOT/tilelayout/.lake/build/bin/check_tilelayout"
