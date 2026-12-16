# Reviewing a base image bump

`packages/create-choreo-app/templates/tiers/container/Containerfile` is the file every new container app starts from. Its two `FROM` lines name the same image, `node:<version>-slim@sha256:<index digest>`, written out twice because Dependabot only moves literal lines. Dependabot's `docker` entry watches that one directory and ignores Node majors.

No image is built in this repository. CI reads the file (the unit test "the Containerfile meets the tier check" and the `tier` check in `test-app`) and builds the app on the runner's Node 22, never in the image. So the checks below are the review.

## Checks

1. **The digest is what the tag serves.**
   ```bash
   .claude/skills/dependabot-review/scripts/image-digest.sh node:<new tag>
   ```
   The printed digest must equal the new digest in the PR, with an index content type (`image.index` or `manifest.list`). A different digest means the tag moved again after Dependabot opened the PR (this PR is stale; say so) or the PR's digest is not what the tag serves. Either is NEEDS ATTENTION. This is the decisive check.
2. **Both FROM lines moved and match.**
   ```bash
   gh pr diff <N> | grep -E '^[-+]FROM'
   ```
   Two `+FROM` lines with the same tag and digest. One moved and one left behind is NEEDS ATTENTION with the fix.
3. **The tag means the same thing.** It must still be Node 22 and `-slim`. The new Node version must satisfy the `engines` range in `packages/create-choreo-app/src/manifest.json` (`^22.22.3 || ^24.15.0` on 2026-12-15), because the template's `.npmrc` has `engine-strict` and the image runs `npm ci`. A Node major should not arrive: `.github/dependabot.yml` ignores it. If one does, the rule is broken: NEEDS ATTENTION, fix the rule. A change of variant (away from `-slim`) or of Debian release is NEEDS ATTENTION until a person builds a container app's image from the template (SKILL.md step 4).
4. **Age.**
   ```bash
   curl -s https://hub.docker.com/v2/repositories/library/node/tags/<new tag> | jq '{digest, tag_last_pushed}'
   gh api 'repos/nodejs/docker-node/commits?path=22&per_page=5' --jq '.[] | "\(.commit.committer.date) \(.commit.message|split("\n")[0])"'
   ```
   `tag_last_pushed` under 7 days ago is NEEDS ATTENTION with the date it turns 7 days old. The second command says why the image moved: a Node release leaves a commit, and a Debian-only rebuild leaves none. A "[security]" Node release is a reason to merge once it is 7 days old.
5. **Publisher.** `node` on Docker Hub is a Docker Official Image. Any other registry or repository in a `FROM` line is NEEDS ATTENTION.
6. **CI.** `test` and the container leg of `test-app` green on the PR's head. They prove the file still has two pinned images, a non-root user and a health check. They do not prove the image builds.

## What the next release ships

The new `FROM` lines, to every container app made after it. Apps that already exist keep their own Containerfile and get the bump from their own Dependabot.
