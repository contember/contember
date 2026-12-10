#!/bin/bash
set -e

for dir in packages/*; do
  if [ -f "$dir/package.json" ]; then
    if ! grep -q '"private": true' "$dir/package.json"; then
      name=$(node -p "require('./$dir/package.json').name")
      version=$(node -p "require('./$dir/package.json').version")
      # A failed publish is retried once: a transient registry or Sigstore error (e.g. a Rekor 409) can fail an attempt
      # that may still have landed, which the `npm view` check of the next attempt then skips.
      for attempt in 1 2; do
        # Let a re-run finish a partially published release instead of dying on the
        # first EPUBLISHCONFLICT. A failed `npm view` (404, network) publishes anyway.
        if npm view "$name@$version" version >/dev/null 2>&1; then
          echo "Skipping $name@$version, already on the registry."
          break
        fi
        if (cd "$dir" && npm publish "$(bun pm pack | grep '\.tgz$')" --tag "$NPM_TAG" --access public --provenance); then
          break
        fi
        if [ "$attempt" = 2 ]; then
          exit 1
        fi
        echo "Publishing $name@$version failed, retrying once in 30 s."
        sleep 30
      done
    fi
  fi
done
