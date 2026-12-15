#!/usr/bin/env node
// Everything that moves in package-lock.json for a Dependabot PR, plus what the npm registry and OSV say
// about each new version. Read-only: it fetches both lockfiles through `gh` and queries public endpoints.
// Nothing is installed and no checkout happens.
//
//   node .claude/skills/dependabot-review/scripts/lockfile-changes.mjs <pr-number> [--json] [--no-registry]
//
// Why this exists: a raw lockfile diff hides what matters. Dependabot's 7-day cooldown applies to the
// dependency it bumps, not to the transitive packages the lockfile picks up on the way, so a transitive
// entry can be hours old. Supply-chain compromises show up as a new publisher, a lost provenance
// attestation, an install script that was not there before, a new dependency at patch level, a tarball
// that doubled in size, or a `resolved` URL that is not the registry. This script surfaces all of those.
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const pr = args.find((a) => /^\d+$/.test(a));
if (!pr) {
  console.error('usage: lockfile-changes.mjs <pr-number> [--json] [--no-registry]');
  process.exit(2);
}
const asJson = args.includes('--json');
const noRegistry = args.includes('--no-registry');

const gh = (...a) =>
  execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const prInfo = JSON.parse(gh('pr', 'view', pr, '--json', 'headRefOid,baseRefName,title,files,url'));
const cmp = JSON.parse(gh('api', `repos/{owner}/{repo}/compare/${prInfo.baseRefName}...${prInfo.headRefOid}`));
const baseSha = cmp.merge_base_commit.sha;
const headSha = prInfo.headRefOid;
const lockfiles = prInfo.files.map((f) => f.path).filter((p) => /(^|\/)package-lock\.json$/.test(p));
if (!lockfiles.length) {
  console.log(`PR #${pr} does not change a package-lock.json.`);
  process.exit(0);
}
const raw = (path, ref) => {
  try {
    return gh(
      'api',
      '-H',
      'Accept: application/vnd.github.raw+json',
      `repos/{owner}/{repo}/contents/${path}?ref=${ref}`,
    );
  } catch {
    return null;
  }
};

const nameOf = (key) => {
  const i = key.lastIndexOf('node_modules/');
  return i === -1 ? key : key.slice(i + 'node_modules/'.length);
};
const semver = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v ?? '');
  return m ? m.slice(1, 4).map(Number) : null;
};
const jump = (a, b) => {
  const x = semver(a),
    y = semver(b);
  if (!x || !y) return '?';
  if (x[0] !== y[0]) return 'major';
  if (x[1] !== y[1]) return 'minor';
  if (x[2] !== y[2]) return 'patch';
  return 'same';
};
const host = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url ? '(unparseable)' : '(none)';
  }
};

const oldByName = new Map(); // name -> versions present anywhere in the old lockfile (baseline for added copies)
const declared = []; // {file, dep, old, new, field}
const entries = []; // lockfile entry changes
const flags = [];
for (const lf of lockfiles) {
  const oldText = raw(lf, baseSha),
    newText = raw(lf, headSha);
  if (!oldText || !newText) {
    flags.push(`could not fetch ${lf} at both ${baseSha.slice(0, 7)} and ${headSha.slice(0, 7)}`);
    continue;
  }
  const o = JSON.parse(oldText),
    n = JSON.parse(newText);
  if (o.lockfileVersion !== n.lockfileVersion)
    flags.push(`${lf}: lockfileVersion ${o.lockfileVersion} -> ${n.lockfileVersion}`);
  const op = o.packages ?? {},
    np = n.packages ?? {};
  const keys = new Set([...Object.keys(op), ...Object.keys(np)]);
  const oldNames = new Set(
    Object.keys(op)
      .filter((k) => k.includes('node_modules/'))
      .map(nameOf),
  );
  for (const [k, v] of Object.entries(op)) {
    if (!k.includes('node_modules/') || v?.link || !v?.version) continue;
    const nm = nameOf(k);
    oldByName.set(nm, (oldByName.get(nm) ?? new Set()).add(v.version));
  }
  const newNames = new Set(
    Object.keys(np)
      .filter((k) => k.includes('node_modules/'))
      .map(nameOf),
  );
  for (const k of [...keys].sort()) {
    const a = op[k],
      b = np[k];
    if (!k.includes('node_modules/')) {
      // Root ("") or a workspace: compare what it declares.
      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        const da = a?.[field] ?? {},
          db = b?.[field] ?? {};
        for (const dep of new Set([...Object.keys(da), ...Object.keys(db)])) {
          if (da[dep] !== db[dep])
            declared.push({
              file: k ? `${k}/package.json` : 'package.json',
              field,
              dep,
              old: da[dep] ?? null,
              new: db[dep] ?? null,
            });
        }
      }
      continue;
    }
    if (a?.link || b?.link) continue;
    const name = nameOf(k);
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    const e = { path: k, name, old: a?.version ?? null, new: b?.version ?? null, flags: [], kind: null };
    if (!a) e.kind = oldNames.has(name) ? 'added copy' : 'NEW PACKAGE';
    else if (!b) e.kind = newNames.has(name) ? 'removed copy' : 'removed';
    else e.kind = a.version === b.version ? 'metadata' : jump(a.version, b.version);
    e.dev = !!(b ?? a)?.dev;
    e.optional = !!(b ?? a)?.optional;
    e.peer = !!(b ?? a)?.peer;
    e.resolved = b?.resolved ?? null;
    if (b) {
      const h = host(b.resolved);
      if (h !== 'registry.npmjs.org') e.flags.push(`resolved from ${h}`);
      if (!b.integrity) e.flags.push('no integrity hash');
      if (b.hasInstallScript && !a?.hasInstallScript) e.flags.push('install script newly present in the lockfile');
      else if (b.hasInstallScript)
        e.flags.push('has install script (unchanged; CI runs install scripts here)');
      if (a && a.license !== b.license) e.flags.push(`license ${a.license ?? '?'} -> ${b.license ?? '?'}`);
      const ba = Object.keys(a?.bin ?? {}),
        bb = Object.keys(b.bin ?? {});
      const newBins = bb.filter((x) => !ba.includes(x));
      if (a && newBins.length) e.flags.push(`new bin: ${newBins.join(', ')}`);
      const da = Object.keys(a?.dependencies ?? {}),
        db = Object.keys(b.dependencies ?? {});
      const newDeps = db.filter((x) => !da.includes(x));
      if (a && newDeps.length) e.flags.push(`new dependencies: ${newDeps.join(', ')}`);
      if (e.kind === 'major' && e.dev === false) e.flags.push('major jump in a runtime dependency');
      if (e.kind === 'NEW PACKAGE' && !e.dev) e.flags.push('new runtime package');
    }
    entries.push(e);
  }
}

// A package that merely moved in the tree (same name and version, one path removed and another added) is npm's
// resolver dodging a peer conflict or hoisting. It is noise for the review, so it is summarised, not tabled.
const relocated = [];
{
  const added = entries.filter((e) => !e.old && e.new);
  const removed = entries.filter((e) => e.old && !e.new);
  for (const a of added) {
    const twin = removed.find((rm) => rm.name === a.name && rm.old === a.new && !rm.paired);
    if (twin) {
      a.paired = twin.paired = true;
      relocated.push(`${a.name}@${a.new}: ${twin.path} -> ${a.path}`);
    }
  }
}
const tabled = entries.filter((e) => !e.paired);

// ---------- Registry and OSV ----------
const unique = new Map(); // name -> {old:Set, new:Set}
for (const e of tabled) {
  const u = unique.get(e.name) ?? { old: new Set(), new: new Set() };
  if (e.old) u.old.add(e.old);
  if (e.new) u.new.add(e.new);
  unique.set(e.name, u);
}
// An added copy has no old version of its own; the baseline is whatever version of that name the old lockfile
// had elsewhere in the tree. Only a genuinely new package has no baseline at all.
for (const [name, u] of unique) {
  if (!u.old.size && oldByName.has(name)) for (const v of oldByName.get(name)) if (!u.new.has(v)) u.old.add(v);
}
const registry = {};
const osv = {};
async function pool(items, n, fn) {
  const out = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) out.push(await fn(items[i++]));
    }),
  );
  return out;
}
if (!noRegistry) {
  await pool(
    [...unique.entries()].filter(([, u]) => u.new.size),
    6,
    async ([name, u]) => {
      const r = {};
      try {
        const res = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2F')}`, {
          headers: { accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const p = await res.json();
        r.latest = p['dist-tags']?.latest;
        r.maintainers = (p.maintainers ?? []).map((m) => m.name).sort();
        r.created = p.time?.created ?? null;
        r.versions = {};
        for (const v of [...u.old, ...u.new]) {
          const pv = p.versions?.[v];
          r.versions[v] = pv
            ? {
                time: p.time?.[v] ?? null,
                publisher: pv._npmUser?.name ?? null,
                provenance: !!pv.dist?.attestations?.provenance,
                attestationsUrl: pv.dist?.attestations?.url ?? null,
                signatures: (pv.dist?.signatures ?? []).length,
                deprecated: pv.deprecated ?? null,
                installScripts: Object.keys(pv.scripts ?? {}).filter((s) =>
                  ['preinstall', 'install', 'postinstall'].includes(s),
                ),
                unpackedSize: pv.dist?.unpackedSize ?? null,
                fileCount: pv.dist?.fileCount ?? null,
                deps: Object.keys(pv.dependencies ?? {}),
                repository: typeof pv.repository === 'string' ? pv.repository : (pv.repository?.url ?? null),
                engines: pv.engines?.node ?? null,
                bins: Object.keys(pv.bin ?? {}),
              }
            : { missing: true, time: p.time?.[v] ?? null };
        }
        // The provenance bundle names the repository and workflow that built the tarball. That is the fact
        // that turns "publisher: GitHub Actions" into something checkable: it must be the project's own repo.
        for (const v of u.new) {
          const pv = r.versions[v];
          if (!pv || !pv.attestationsUrl) continue;
          try {
            const ares = await fetch(pv.attestationsUrl);
            if (!ares.ok) throw new Error(`HTTP ${ares.status}`);
            const att = await ares.json();
            for (const a of att.attestations ?? []) {
              const payload = JSON.parse(
                Buffer.from(a.bundle?.dsseEnvelope?.payload ?? '', 'base64').toString('utf8') || '{}',
              );
              const pred = payload.predicate ?? {};
              const wf = pred.buildDefinition?.externalParameters?.workflow; // SLSA v1
              const cfg = pred.invocation?.configSource; // SLSA v0.2
              const repo = wf?.repository ?? (cfg?.uri ? cfg.uri.replace(/^git\+/, '').split('@')[0] : null);
              const path = wf?.path ?? cfg?.entryPoint ?? null;
              const ref = wf?.ref ?? null;
              if (repo)
                pv.attestedRepo = {
                  repo,
                  path,
                  ref,
                  builder: pred.runDetails?.builder?.id ?? pred.builder?.id ?? null,
                };
            }
          } catch (err) {
            pv.attestationError = String(err.message);
          }
        }
      } catch (err) {
        r.error = String(err.message);
      }
      registry[name] = r;
    },
  );
  // OSV, both old and new versions, one batch.
  const queries = [];
  for (const [name, u] of unique)
    for (const v of [...u.old, ...u.new]) queries.push({ package: { name, ecosystem: 'npm' }, version: v });
  try {
    for (let i = 0; i < queries.length; i += 500) {
      const chunk = queries.slice(i, i + 500);
      const res = await fetch('https://api.osv.dev/v1/querybatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ queries: chunk }),
      });
      const body = await res.json();
      (body.results ?? []).forEach((r, j) => {
        const q = chunk[j];
        osv[`${q.package.name}@${q.version}`] = (r.vulns ?? []).map((v) => v.id);
      });
    }
  } catch (err) {
    flags.push(`OSV query failed: ${err.message}`);
  }
}

// Derived registry flags per changed version.
const regFlags = [];
// Brand-new packages: who maintains them, and does that match a direct dependency this PR bumps? A new scope full
// of packages with the same maintainers as the parent (TypeScript 7's platform binaries) is one thing; a new
// package nobody else in the tree vouches for is another.
const directNames = new Set(declared.map((d) => d.dep));
const newPackages = tabled.filter((e) => e.kind === 'NEW PACKAGE').map((e) => e.name);
const newPackageNotes = [];
for (const name of new Set(newPackages)) {
  const r = registry[name];
  if (!r || r.error) continue;
  const ageDays = r.created ? Math.floor((Date.now() - Date.parse(r.created)) / 86400000) : null;
  const vouched = [...directNames].filter(
    (d) =>
      registry[d] && !registry[d].error && JSON.stringify(registry[d].maintainers) === JSON.stringify(r.maintainers),
  );
  newPackageNotes.push(
    `${name}: package created ${r.created ? r.created.slice(0, 10) : '?'} (${ageDays ?? '?'} d), ${r.maintainers.length} maintainers${vouched.length ? `, identical to ${vouched.join(', ')}` : ''}`,
  );
  if (ageDays !== null && ageDays < 30) regFlags.push(`${name}: the package itself was created ${ageDays} days ago`);
  if (!vouched.length)
    regFlags.push(
      `${name}: new to the tree and its maintainers (${r.maintainers.join(', ') || 'none listed'}) match no direct dependency this PR changes; look at who pulls it in and why`,
    );
}
for (const [name, u] of unique) {
  const r = registry[name];
  if (!r) continue;
  if (r.error) {
    regFlags.push(`${name}: registry lookup failed (${r.error})`);
    continue;
  }
  const olds = [...u.old],
    news = [...u.new];
  for (const nv of news) {
    const b = r.versions[nv];
    if (b.missing) {
      regFlags.push(`${name}@${nv}: version is not in the registry's version list (unpublished?)`);
      continue;
    }
    const ageDays = b.time ? (Date.now() - Date.parse(b.time)) / 86400000 : null;
    if (ageDays !== null && ageDays < 7)
      regFlags.push(
        `${name}@${nv}: published ${ageDays.toFixed(1)} days ago, under 7 days old (the cooldown does not cover transitives or security updates)`,
      );
    if (b.deprecated) regFlags.push(`${name}@${nv}: deprecated: ${b.deprecated}`);
    if (b.installScripts.length)
      regFlags.push(
        `${name}@${nv}: declares ${b.installScripts.join(', ')} (CI's npm ci runs install scripts here; read the tarball if this is new)`,
      );
    if (r.latest && semver(nv) && semver(r.latest) && nv !== r.latest) {
      const cmpv = semver(nv)
        .map((x, i) => x - semver(r.latest)[i])
        .find((d) => d !== 0);
      if (cmpv > 0)
        regFlags.push(
          `${name}@${nv}: newer than dist-tag latest (${r.latest}); a maintainer may have moved latest back, which is what happens after a bad release`,
        );
    }
    for (const ov of olds) {
      const a = r.versions[ov];
      if (!a || a.missing) continue;
      if (a.publisher && b.publisher && a.publisher !== b.publisher) {
        const known = r.maintainers.includes(b.publisher);
        const how = b.provenance
          ? "the new version carries a provenance attestation, so this is CI (trusted) publishing; confirm the attested repository is the project's"
          : known
            ? 'the new publisher is a current maintainer'
            : 'the new publisher is NOT in the current maintainer list and there is no provenance; inspect the tarball';
        regFlags.push(`${name}: publisher changed ${a.publisher} -> ${b.publisher} (${ov} -> ${nv}); ${how}`);
      }
      if (a.provenance && !b.provenance) regFlags.push(`${name}@${nv}: provenance attestation LOST (${ov} had one)`);
      if (!a.installScripts.length && b.installScripts.length)
        regFlags.push(`${name}@${nv}: install script introduced (${b.installScripts.join(', ')}); ${ov} had none`);
      const newDeps = b.deps.filter((d) => !a.deps.includes(d));
      if (newDeps.length && jump(ov, nv) !== 'major')
        regFlags.push(`${name}@${nv}: new dependencies in a ${jump(ov, nv)} release: ${newDeps.join(', ')}`);
      if (a.unpackedSize && b.unpackedSize && b.unpackedSize / a.unpackedSize > 1.5)
        regFlags.push(
          `${name}@${nv}: unpacked size ${a.unpackedSize} -> ${b.unpackedSize} bytes (x${(b.unpackedSize / a.unpackedSize).toFixed(1)})`,
        );
      if (a.repository && b.repository && a.repository !== b.repository)
        regFlags.push(`${name}@${nv}: repository URL changed ${a.repository} -> ${b.repository}`);
      const newBins = b.bins.filter((x) => !a.bins.includes(x));
      if (newBins.length) regFlags.push(`${name}@${nv}: new bin entries ${newBins.join(', ')}`);
      if (a.engines !== b.engines)
        regFlags.push(
          `${name}@${nv}: engines.node ${a.engines ?? '(unset)'} -> ${b.engines ?? '(unset)'} (this repo runs Node >=24 <25)`,
        );
    }
    if (b.attestedRepo && b.repository) {
      const norm = (x) =>
        String(x)
          .toLowerCase()
          .replace(/^git\+/, '')
          .replace(/^(https?:\/\/|git:\/\/|ssh:\/\/git@|git@)/, '')
          .replace(/^github\.com[:/]/, 'github.com/')
          .replace(/\.git$/, '')
          .replace(/\/$/, '');
      if (!norm(b.repository).endsWith(norm(b.attestedRepo.repo).replace(/^github\.com\//, ''))) {
        regFlags.push(
          `${name}@${nv}: provenance was built from ${b.attestedRepo.repo}, but the package declares repository ${b.repository}`,
        );
      }
    }
    if (b.attestationError)
      regFlags.push(`${name}@${nv}: could not read the provenance bundle (${b.attestationError})`);
    const vulns = osv[`${name}@${nv}`] ?? [];
    if (vulns.length) regFlags.push(`${name}@${nv}: OSV advisories ${vulns.join(', ')}`);
  }
}

// ---------- Output ----------
if (asJson) {
  console.log(
    JSON.stringify(
      {
        pr: prInfo,
        baseSha,
        headSha,
        declared,
        entries: tabled,
        relocated,
        newPackageNotes,
        registry,
        osv,
        flags,
        regFlags,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}
const out = [];
out.push(`# npm changes in PR #${pr}: ${prInfo.title}`);
out.push(
  `base ${baseSha.slice(0, 7)} (merge-base with ${prInfo.baseRefName}) -> head ${headSha.slice(0, 7)}; lockfiles: ${lockfiles.join(', ')}`,
);
out.push('');
out.push('## Declared dependencies (package.json files)');
if (!declared.length) out.push('- none: only the lockfile moved (transitive update)');
else {
  out.push('| file | field | dependency | old | new | jump |');
  out.push('|---|---|---|---|---|---|');
  for (const d of declared)
    out.push(
      `| ${d.file} | ${d.field} | ${d.dep} | ${d.old ?? '(added)'} | ${d.new ?? '(removed)'} | ${d.old && d.new ? jump(d.old, d.new) : d.old ? 'removed' : 'added'} |`,
    );
}
out.push('');
out.push('## Lockfile entries');
out.push('| package | path | old | new | change | dev | flags |');
out.push('|---|---|---|---|---|---|---|');
for (const e of tabled)
  out.push(
    `| ${e.name} | ${e.path} | ${e.old ?? '-'} | ${e.new ?? '-'} | ${e.kind} | ${e.dev ? 'dev' : e.optional ? 'optional' : 'runtime'} | ${e.flags.join('; ') || ''} |`,
  );
if (relocated.length) {
  out.push('');
  out.push(`${relocated.length} entries relocated with no version change (npm dodging a peer conflict or hoisting):`);
  for (const l of relocated.slice(0, 30)) out.push(`- ${l}`);
  if (relocated.length > 30) out.push(`- ... ${relocated.length - 30} more`);
}
if (newPackageNotes.length) {
  out.push('');
  out.push('New packages:');
  for (const l of newPackageNotes) out.push(`- ${l}`);
}
if (!noRegistry) {
  out.push('');
  out.push('## Registry facts (new versions)');
  out.push(
    '| package | version | published | age (d) | publisher (old -> new) | provenance (old -> new) | install scripts | size (old -> new) | latest tag | maintainers | OSV (old / new) |',
  );
  out.push('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [name, u] of unique) {
    const r = registry[name];
    if (!r) continue;
    if (r.error) {
      out.push(`| ${name} | | lookup failed: ${r.error} | | | | | | | | |`);
      continue;
    }
    const olds = [...u.old];
    for (const nv of [...u.new]) {
      const b = r.versions[nv];
      const a = olds.length ? r.versions[olds[0]] : null;
      if (b.missing) {
        out.push(`| ${name} | ${nv} | NOT IN REGISTRY | | | | | | | | |`);
        continue;
      }
      const age = b.time ? ((Date.now() - Date.parse(b.time)) / 86400000).toFixed(1) : '?';
      const prov = `${a ? (a.provenance ? 'yes' : 'no') : '-'} -> ${b.provenance ? 'yes' : 'no'}${b.attestedRepo ? ` (${b.attestedRepo.repo.replace(/^https:\/\/github\.com\//, '')} ${b.attestedRepo.path ?? ''}@${(b.attestedRepo.ref ?? '').replace(/^refs\/(heads|tags)\//, '')})` : ''}`;
      const pub = `${a?.publisher ?? '-'} -> ${b.publisher ?? '?'}`;
      const size = `${a?.unpackedSize ?? '-'} -> ${b.unpackedSize ?? '?'}`;
      const osvOld = olds.map((ov) => (osv[`${name}@${ov}`] ?? []).join(',') || 'none').join(';');
      const osvNew = (osv[`${name}@${nv}`] ?? []).join(',') || 'none';
      out.push(
        `| ${name} | ${nv} | ${b.time ? b.time.slice(0, 10) : '?'} | ${age} | ${pub} | ${prov} | ${b.installScripts.join(',') || 'none'} | ${size} | ${r.latest ?? '?'} | ${r.maintainers.length} | ${osvOld} / ${osvNew} |`,
      );
    }
  }
}
out.push('');
out.push('## Flags');
const all = [
  ...flags,
  ...tabled.flatMap((e) =>
    e.flags
      .filter((f) => !f.startsWith('has install script (unchanged'))
      .map((f) => `${e.name}@${e.new ?? e.old}: ${f}`),
  ),
  ...regFlags,
];
if (!all.length) out.push('- none');
for (const f of all) out.push(`- ${f}`);
console.log(out.join('\n'));
