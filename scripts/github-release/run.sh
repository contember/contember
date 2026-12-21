#!/bin/bash
# Creates the GitHub Release of a version tag, with notes generated from the PRs merged since the previous tag of the same minor line.
set -euo pipefail

if [[ $# -ne 1 ]]; then
	echo "Usage: $0 <tag>"
	exit 1
fi

tag=$1
if ! [[ $tag =~ ^v([0-9]+)\.([0-9]+)\.[0-9]+(-[a-z]+\.[0-9]+)?$ ]]; then
	echo "Invalid tag: $tag (expected e.g. v2.2.0 or v2.2.0-alpha.1)"
	exit 1
fi
major=${BASH_REMATCH[1]}
minor=${BASH_REMATCH[2]}
prerelease=${BASH_REMATCH[3]}

# Without the local tag the previous tag resolves to nothing and the notes would start at the last Release instead.
if ! git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
	echo "Tag $tag is not in the local clone, fetch tags first."
	exit 1
fi

# A re-run of the workflow must not fail on, or overwrite, a Release that already exists.
if view_error=$(gh release view "$tag" 2>&1 >/dev/null); then
	echo "Release $tag already exists, skipping."
	exit 0
elif [[ $view_error != *"release not found"* ]]; then
	echo "Checking for an existing Release $tag failed: $view_error"
	exit 1
fi

# versionsort.suffix=- sorts v2.2.0-rc.1 before v2.2.0.
previous=$(git -c versionsort.suffix=- tag -l "v$major.$minor.*" --sort=-v:refname | grep -A1 -Fx "$tag" | sed -n 2p || true)

args=(--verify-tag --title "$tag" --generate-notes)
if [[ -n $previous ]]; then
	args+=(--notes-start-tag "$previous")
fi
if [[ -n $prerelease ]]; then
	args+=(--prerelease)
fi
# Only the version npm tags `latest` becomes the Latest release, so a patch of an older line does not take it over.
if [[ ${NPM_TAG:-} == latest ]]; then
	args+=(--latest)
else
	args+=(--latest=false)
fi

gh release create "$tag" "${args[@]}"
