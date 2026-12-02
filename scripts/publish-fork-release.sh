#!/usr/bin/env bash
# Publish assets only for the exact fork tag that triggered this run.
set -euo pipefail

if [[ ${GITHUB_EVENT_NAME:-} != push || ${GITHUB_REF_TYPE:-} != tag ]]; then
  echo "Only pushes of a fork release tag can publish assets." >&2
  exit 1
fi
tag=${GITHUB_REF_NAME:?}
version=$(python3 scripts/resolve-release-version.py --ref-type tag --ref-name "$tag")
: "${GH_REPO:?Missing release repository}"
if ! git merge-base --is-ancestor HEAD refs/remotes/origin/master; then
  echo "The tagged commit is outside origin/master." >&2
  exit 1
fi

draft=$(gh release view "$tag" --json isDraft --jq .isDraft 2>/dev/null || true)
if [[ $draft == false ]]; then
  echo "Release $tag is already published."
  exit 0
fi

# Match the filenames emitted by the platform build jobs for this exact version.
# A partial set cannot become a public release.
asset_paths=$(python3 - "$version" "$GH_REPO" "$tag" <<'PYTHON'
import hashlib
import json
import sys
from pathlib import Path

version, repo, tag = sys.argv[1:]
root = Path("release-artifacts")
packages = {
    "windows-amd64": f"AntBrowser-Setup-{version}.exe",
    "darwin-amd64": f"AntBrowser-{version}-macos-amd64.zip",
    "darwin-arm64": f"AntBrowser-{version}-macos-arm64.zip",
    "linux-amd64": f"ant-browser_{version}_amd64.deb",
    "linux-arm64": f"ant-browser_{version}_arm64.deb",
}
archives = [
    f"AntBrowser-{version}-windows-amd64-portable.zip",
    f"AntBrowser-{version}-linux-amd64.tar.gz",
    f"AntBrowser-{version}-linux-arm64.tar.gz",
]
assets = {}
for platform, name in packages.items():
    path = root / name
    if not path.is_file() or path.stat().st_size == 0:
        sys.exit(f"Missing or empty release package for {platform}: {name}")
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1 << 20), b""):
            digest.update(chunk)
    assets[platform] = {"name": name, "sha256": digest.hexdigest()}
for name in archives:
    path = root / name
    if not path.is_file() or path.stat().st_size == 0:
        sys.exit(f"Missing or empty release archive: {name}")

manifest = {
    "version": version,
    "notesUrl": f"https://github.com/{repo}/releases/tag/{tag}",
    "force": False,
    "assets": assets,
}
manifest_name = "update-manifest.json"
(root / manifest_name).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
for name in (*packages.values(), *archives, manifest_name):
    print(root / name)
PYTHON
)
mapfile -t files <<< "$asset_paths"

if [[ $draft != true ]]; then
  notes_file=$(mktemp)
  trap 'rm -f "$notes_file"' EXIT
  notes_args=(--generate-notes)
  if [[ -f "docs/changelogs/$tag.md" ]]; then
    cat "docs/changelogs/$tag.md" > "$notes_file"
    notes_args=()
  fi
  if [[ -f VERSION ]]; then
    full_version=$(<VERSION)
    printf '\n本地版本 `%s`\n' "${full_version%$'\r'}" >> "$notes_file"
  fi
  baseline=$(git log -1 --first-parent --merges --grep='^Upstream-Commit: ' \
    --format='%(trailers:key=Upstream-Ref,key=Upstream-Commit)')
  if [[ -n "$baseline" ]]; then
    printf '\n%s\n' "$baseline" >> "$notes_file"
  fi
  if [[ -s "$notes_file" ]]; then
    notes_args+=(--notes-file "$notes_file")
  fi
  gh release create "$tag" --verify-tag --draft --title "$tag" "${notes_args[@]}"
fi

gh release upload "$tag" "${files[@]}" --clobber
gh release edit "$tag" --draft=false
