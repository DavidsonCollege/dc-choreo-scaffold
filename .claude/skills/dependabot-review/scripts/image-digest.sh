#!/usr/bin/env bash
# Print the digest a registry serves for an image tag right now, without Docker and without pulling.
#
#   .claude/skills/dependabot-review/scripts/image-digest.sh node:22.23.3-slim
#
# Output: <digest>  <content-type>  <ref>. The content type says whether the digest is a multi-arch index
# (what the template's Containerfile pins) or a single-platform manifest. Compare the digest with the
# one in the PR: a mismatch means the tag has moved again since the PR was opened, or the PR's digest is
# not what the tag serves.
set -euo pipefail

ref="${1:-}"
if [[ -z "$ref" ]]; then
  echo "usage: image-digest.sh <registry/repository:tag>" >&2
  exit 2
fi
ref="${ref%%@*}" # drop any digest; we are resolving the tag
first="${ref%%/*}"
if [[ "$ref" == */* && ( "$first" == *.* || "$first" == localhost* ) ]]; then
  registry="$first"
  rest="${ref#*/}"
else
  registry="docker.io"
  rest="$ref"
  [[ "$rest" == */* ]] || rest="library/$rest"
fi
if [[ "$rest" == *:* ]]; then
  repo="${rest%:*}"
  tag="${rest##*:}"
else
  repo="$rest"
  tag="latest"
fi

accept='application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
auth=()
case "$registry" in
  docker.io|index.docker.io|registry-1.docker.io)
    host="registry-1.docker.io"
    token=$(curl -fsS "https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
    auth=(-H "Authorization: Bearer ${token}")
    ;;
  public.ecr.aws)
    host="public.ecr.aws"
    token=$(curl -fsS "https://public.ecr.aws/token/?scope=repository:${repo}:pull" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
    auth=(-H "Authorization: Bearer ${token}")
    ;;
  ghcr.io)
    host="ghcr.io"
    token=$(curl -fsS "https://ghcr.io/token?scope=repository:${repo}:pull" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
    auth=(-H "Authorization: Bearer ${token}")
    ;;
  *)
    host="$registry" # mcr.microsoft.com and other anonymous registries
    ;;
esac

headers=$(curl -fsSI ${auth[@]+"${auth[@]}"} -H "Accept: ${accept}" "https://${host}/v2/${repo}/manifests/${tag}")
digest=$(printf '%s' "$headers" | tr -d '\r' | awk 'tolower($1)=="docker-content-digest:"{print $2}')
ctype=$(printf '%s' "$headers" | tr -d '\r' | awk 'tolower($1)=="content-type:"{print $2}')
if [[ -z "$digest" ]]; then
  echo "no Docker-Content-Digest header from ${host} for ${repo}:${tag}" >&2
  exit 1
fi
printf '%s  %s  %s/%s:%s\n' "$digest" "${ctype:-?}" "$registry" "$repo" "$tag"
