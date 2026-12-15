# Reviewing an npm bump

Run `node .claude/skills/dependabot-review/scripts/lockfile-changes.mjs <N>` first. It diffs the root lockfile at the merge base against the head, lists what each `package.json` declares differently, lists every lockfile entry that moved, transitives included, and for each new version asks the npm registry for publish time, publisher, provenance, install scripts, size and dependencies, then asks OSV about the old and new versions. The flags at the bottom are the starting list. They are not the verdict.

The script's "runtime" column means "not marked dev in the lockfile". Here that is the layer's dependencies and their trees. A runtime package ships to apps only when `packages/choreo-layer/package.json` itself changed; a lockfile-only move of one ships nothing (SKILL.md, "What a merge publishes").

Dependabot groups: `npm-security` (any security update), `nuxt` (`@nuxt/kit` alone), `tailwind` (`tailwindcss` and `@tailwindcss/*`, majors included), `npm-minor-patch` (the rest, minor and patch). Any other major is a PR of its own.

## Reading the registry facts

| Column or flag | Means | Weight |
|---|---|---|
| age under 7 days | Published inside the seven-day window. Transitives and security updates can get here; the cooldown does not cover them. | NEEDS ATTENTION until the date it turns 7 days old |
| publisher changed, to "GitHub Actions" with provenance | The project moved to trusted publishing from its own CI | Note it, and confirm the attestation names the project's own repository |
| publisher changed, to a current maintainer | A handover between co-maintainers | Note |
| publisher changed, to an account that is no maintainer | A version from an unknown account | NEEDS ATTENTION until the tarball is read |
| provenance lost | The old version was attested from the project's CI and the new one was published from somewhere else | NEEDS ATTENTION until explained |
| install script introduced | `preinstall`, `install` or `postinstall` appeared. It runs in CI and in the release job here. | NEEDS ATTENTION until the tarball is read |
| new dependencies in a minor or patch | A package gained dependencies without a major | Look each one up: `npm view <dep> time.created maintainers repository`. New, unknown or similar-named packages are the typosquat pattern |
| unpacked size x1.5 | The tarball grew a lot | Read the tarball: a bundled payload is the usual cause |
| resolved from <host> | A lockfile entry that `registry.npmjs.org` does not serve | NEEDS ATTENTION, no exceptions |
| newer than dist-tag latest | The new version exists but `latest` points back at an older one | A maintainer pulled `latest` back. Find out why before merging (`npm view <pkg> time --json`, the project's issues) |
| not in registry | The version was unpublished | NEEDS ATTENTION |
| OSV advisories on the new version | Known vulnerability | NEEDS ATTENTION |
| OSV advisories on the old version | The bump fixes something | A reason to merge once it is 7 days old |
| engines.node changed | The package declares a new Node range | It must still include Node 22.22.3, or `engine-strict` fails the install |

## Reading a tarball

Do it whenever the table says so, or a package is brand new to the tree with maintainers that match nothing already here. `npm pack` downloads without installing and without running scripts. Each archive goes into its own empty directory under the scratchpad. Nothing from it is ever executed.

```bash
mkdir -p "$S/old" "$S/new"
npm pack <pkg>@<old> --pack-destination "$S/old" --silent && tar -xzf "$S"/old/*.tgz -C "$S/old"
npm pack <pkg>@<new> --pack-destination "$S/new" --silent && tar -xzf "$S"/new/*.tgz -C "$S/new"
diff -rq "$S/old/package" "$S/new/package"
diff -r  "$S/old/package" "$S/new/package" | grep -E '^> ' | grep -nE 'https?://|child_process|process\.env|eval\(|atob\(|base64' | head -40
```

A file the project's repository does not have and its build does not explain, minified code where the old version had none, or a network address that is not in the project's source: NEEDS ATTENTION, and say what you saw.

## By package

- **Lockfile-only PRs** (a transitive, usually a security update). The `test` check is decisive. Nothing ships.
- **`ajv`, `ajv-formats`** (dev). Only the command line's tests import them, to check the passport schema (`grep -rn "from 'ajv" packages/create-choreo-app/test`). The `test` check is decisive. Nothing ships.
- **`yaml`**. Declared in both packages at one version: a test tool for the command line, a runtime dependency of the layer. Dependabot must move both `package.json` files in one PR. One without the other is NEEDS ATTENTION.
- **`@nuxt/kit`** (the `nuxt` group). `nuxt` depends on `@nuxt/kit` at exactly its own version (`npm view nuxt@<v> dependencies.@nuxt/kit`), and `src/manifest.json` gives every app `nuxt`. A PR that moves the layer's kit and leaves the manifest's `nuxt` behind puts two copies of kit in every app, and CI does not catch it. Such a PR is always NEEDS ATTENTION: "flips when: manifest.json's nuxt is at the same version in the same change". That change is made by hand in a pull request of its own, and Dependabot closes its PR once `main` has the new kit. Check the new `nuxt` version on OSV and for age as well.
- **`tailwindcss`, `@tailwindcss/vite`** (the `tailwind` group). `@tailwindcss/vite` depends on `tailwindcss` at exactly its own version. They move together. `test-app` builds real pages with them.
- **`h3`**. The layer's server handlers import it, and Nuxt's server (Nitro) brings its own copy. A major of `h3` in the layer alone is NEEDS ATTENTION until Nuxt in `manifest.json` uses the same major (`npm view @nuxt/nitro-server@<nuxt version> dependencies.h3`; `^1.15.11` on 2026-12-15). The container leg of `test-app` is the proof for a minor or patch.
- **`jose`**. Every token the `/api` guard accepts goes through `jwtVerify` and `createRemoteJWKSet` in `packages/choreo-layer/lib/security.js`. For a major, read the release notes against those two calls. The layer's unit tests and the guard probe in `test-app` (container) are the proof.

## Majors

1. Release notes for the major, from the project's releases or its changelog at the tag.
2. What this repo imports: `grep -rnE "from ['\"]<pkg>" packages --include='*.js' --include='*.ts' --include='*.vue'`. Map every breaking item to a usage, or state that no usage touches it.
3. `npm view <pkg>@<new> engines peerDependencies --json` against the old version. A Node floor above 22.22.3 or a peer range that excludes what `manifest.json` installs is NEEDS ATTENTION.
4. Every `ci.yml` check green on the PR's current head.
