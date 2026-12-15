# Reviewing a GitHub Actions bump

Every `uses:` line here is pinned to a 40-character SHA with a `# vX.Y.Z` comment. Dependabot moves the SHA and the comment together, in one `actions` group PR. The actions run with the job's token. In `ci.yml` that token is read-only. In `release.yml` the job holds `contents: write`, `id-token: write` and `attestations: write`, so a bad action there could publish a release under this repository's name.

Run `node .claude/skills/dependabot-review/scripts/actions-changes.mjs <N> --fleet-dir ~/Sites/choreo` first. Per action it prints the old and new pin, the tag-to-SHA check, the release's age, whether the commit is on the default branch, the inputs, outputs and `runs:` contract at both SHAs with a diff, the inputs this repo passes, the files that changed between the SHAs, and how sibling repos pin the same action.

## What the output means

**Tag -> SHA "matches".** The release tag resolves, through an annotated tag if there is one, to exactly the pinned commit. "MISMATCH" means the tag moved after Dependabot opened the PR, or the PR's SHA is not the release: NEEDS ATTENTION. Read the tag (`gh api repos/<o>/<r>/git/ref/tags/<tag>`) and the commit (`gh api repos/<o>/<r>/commits/<sha>`).

**Release age.** Under 7 days is NEEDS ATTENTION with the date it turns 7 days old. Where the script prints "no release" for a tag-only action, use the commit date and say so.

**On default branch.** A "no" is a note. Some actions release from a `releases/*` branch. Confirm with `gh api repos/<o>/<r>/compare/<branch>...<sha> --jq .status` (`behind` or `identical` means the SHA is on it).

**Contract diff.** The decisive check. What this repo passes today:

| Action | Inputs passed | Outputs read |
|---|---|---|
| `actions/checkout` | `persist-credentials`, `repository`, `ref`, `path`, `fetch-depth` | none |
| `actions/setup-node` | `node-version` | none |
| `actions/attest-build-provenance` | `subject-path` | `bundle-path` |

Recount with `grep -n -A6 'uses: ' .github/workflows/*.yml` and `grep -n 'steps\.[a-z-]*\.outputs' .github/workflows/*.yml`.

- An input we pass that was removed or renamed: NEEDS ATTENTION with the fix.
- An input now required that we do not pass: NEEDS ATTENTION.
- A changed default for an input we leave unset: read what it does. `setup-node`'s `cache` and `checkout`'s `fetch-depth` and `fetch-tags` matter here: the release checks that the tagged commit is on `main` and needs the full history.
- `bundle-path` disappearing from `attest-build-provenance`: NEEDS ATTENTION. The release copies that file into the release's assets, and builders without a GitHub sign-in verify with it.
- `runs.using` moved to a newer Node: say so. GitHub-hosted `ubuntu-latest` is the only runner here.
- `runs.pre` or `runs.post` appearing: new code runs before or after the step. Read it.

**Compare file list.** Node actions ship a compiled `dist/`. A dist change with a `src/` change is normal. A dist change with only `package.json` and the lockfile moving is a dependency rebuild; look at what moved. A dist change with no source and no package change is the flag that matters. Then compare the set of hostnames in the old and new bundles, since a line diff of a bundle is useless:

```bash
mkdir -p "$S/old" "$S/new"
for f in $(gh api repos/<o>/<r>/compare/<old>...<new> --jq '.files[] | select(.filename|startswith("dist/")) | .filename'); do
  mkdir -p "$S/old/$(dirname "$f")" "$S/new/$(dirname "$f")"
  gh api -H 'Accept: application/vnd.github.raw+json' "repos/<o>/<r>/contents/$f?ref=<old>" > "$S/old/$f"
  gh api -H 'Accept: application/vnd.github.raw+json' "repos/<o>/<r>/contents/$f?ref=<new>" > "$S/new/$f"
done
hosts() { grep -rhoE 'https?://[A-Za-z0-9._-]+' "$1" | sort -u; }
comm -13 <(hosts "$S/old") <(hosts "$S/new")        # hostnames only the new bundle has
```

Do this always for `actions/attest-build-provenance`, because it holds the signing identity, and whenever built output changed without source. Otherwise it is optional, written "not done: optional" if skipped. A hostname only the new bundle has, which the release notes do not explain, is NEEDS ATTENTION. Never execute what you downloaded.

**Composite actions.** `attest-build-provenance` is a composite that calls `actions/attest`. A change in the script's step count means its own `uses:` lines changed. Read them and confirm each nested `uses:` is pinned by SHA:

```bash
gh api "repos/actions/attest-build-provenance/contents/action.yml?ref=<new>" --jq .content | base64 -d | grep -n 'uses:'
```

## Majors

Say in one line why each major was cut, from the release notes. Most are Node runtime moves. A new permission a version needs is a workflow change: `ci.yml` grants `contents: read` only, so a step needing more fails loudly.

## What PR CI does and does not exercise

`ci.yml` runs on the PR, so green `test`, `sync`, `governance-app` and `test-app` checks prove `actions/checkout` and `actions/setup-node` at the new pin on `ubuntu-latest`. Confirm the run fetched the new SHA: `gh run view <run-id> --log | grep 'Download action repository'`.

`release.yml` runs only on a pushed tag. `actions/attest-build-provenance` is never exercised by a PR, and `checkout` with `fetch-depth: 0` is exercised only there. The first proof is the next release. Say so in the report, and tell the person to watch that run.

## Fleet

Information only. The script lists every repo under the fleet directory with the same action and its pin. A sibling already on the new pin with a green run on that head is evidence the pin works:

```bash
gh run list -R <owner>/<repo> -L 5 --json workflowName,conclusion,headSha,createdAt,url
gh api "repos/<owner>/<repo>/contents/.github/workflows/<file>?ref=<headSha>" --jq .content | base64 -d | grep -n '<owner>/<action>@'
```
