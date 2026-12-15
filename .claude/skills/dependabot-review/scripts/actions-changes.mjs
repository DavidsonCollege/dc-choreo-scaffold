#!/usr/bin/env node
// Facts about every GitHub Action a Dependabot PR bumps. Read-only: it fetches the PR diff and the
// head workflows through `gh`, then asks the GitHub API about each action. It never checks anything out.
//
//   node .claude/skills/dependabot-review/scripts/actions-changes.mjs <pr-number> [--fleet-dir ~/Sites/choreo] [--json]
//
// For each bumped action it reports:
//   - old and new SHA and version comment, and where this repo uses it
//   - whether the new SHA is the commit the release tag points to, whether a release exists for that
//     tag, when it was published, and whether the commit sits on the default branch
//   - the input, output and `runs:` contract at the old and new SHA, with a diff
//   - the inputs and outputs this repo's workflows actually use, cross-referenced against that diff
//   - which files changed between the two SHAs (a dist-only or action.yml change is worth reading)
//   - how the other repos under --fleet-dir pin the same action (information, not a blocker)
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const args = process.argv.slice(2);
const pr = args.find((a) => /^\d+$/.test(a));
if (!pr) {
  console.error('usage: actions-changes.mjs <pr-number> [--fleet-dir <dir>] [--json]');
  process.exit(2);
}
const fleetDir = (args.includes('--fleet-dir') ? args[args.indexOf('--fleet-dir') + 1] : '~/Sites').replace(
  /^~/,
  homedir(),
);
const asJson = args.includes('--json');

const gh = (...a) =>
  execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const ghJson = (path, opts = []) => {
  try {
    return JSON.parse(gh('api', path, ...opts));
  } catch (e) {
    return {
      __error: String(e.stderr || e.message)
        .trim()
        .split('\n')
        .slice(-1)[0],
    };
  }
};

// ---------- 1. The pins the PR changes ----------
const prInfo = JSON.parse(gh('pr', 'view', pr, '--json', 'headRefOid,baseRefName,files,title,author,url'));
const diff = gh('pr', 'diff', pr);
const usesRe = /^([-+])\s+(?:-\s+)?uses:\s*([^@\s]+)@([0-9a-f]{40}|[^\s#]+)\s*(?:#\s*(\S+))?/;
const changes = new Map(); // action -> {old:{sha,ver}, new:{sha,ver}}
for (const line of diff.split('\n')) {
  const m = usesRe.exec(line);
  if (!m) continue;
  const [, sign, action, ref, ver] = m;
  const entry = changes.get(action) ?? {};
  entry[sign === '-' ? 'old' : 'new'] = { sha: ref, ver: ver ?? '' };
  changes.set(action, entry);
}
if (changes.size === 0) {
  console.log(`PR #${pr} changes no \`uses:\` lines.`);
  process.exit(0);
}

// ---------- 2. How this repo uses each action, at the PR head ----------
const headSha = prInfo.headRefOid;
const workflowFiles = prInfo.files.map((f) => f.path).filter((p) => /^\.github\/workflows\/.*\.ya?ml$/.test(p));
// Also include workflows the PR did not touch: the contract check applies to every call site.
const allWorkflows = new Set(workflowFiles);
try {
  const tree = ghJson(`repos/{owner}/{repo}/contents/.github/workflows?ref=${headSha}`);
  if (Array.isArray(tree))
    for (const f of tree) if (/\.ya?ml$/.test(f.name)) allWorkflows.add(`.github/workflows/${f.name}`);
} catch {}
const fileText = (path, ref) => {
  const r = ghJson(`repos/{owner}/{repo}/contents/${path}?ref=${ref}`);
  return r && r.content ? Buffer.from(r.content, 'base64').toString('utf8') : null;
};
const usage = new Map(); // action -> [{file, job, inputs:[], outputsUsed:[]}]
for (const wf of allWorkflows) {
  const text = fileText(wf, headSha);
  if (!text) continue;
  const lines = text.split('\n');
  let job = '?';
  for (let i = 0; i < lines.length; i++) {
    const jm = /^  ([A-Za-z0-9_-]+):\s*$/.exec(lines[i]);
    if (jm) job = jm[1];
    const um = /^(\s*)(?:-\s+)?uses:\s*([^@\s]+)@/.exec(lines[i]);
    if (!um || !changes.has(um[2])) continue;
    const col = lines[i].indexOf('uses:');
    // Walk the rest of this step: lines whose key column is >= col, stop at the next `- ` at the step's column.
    const inputs = [];
    let id = null;
    let withCol = null;
    for (let j = i - 1; j >= 0 && /^\s*(-\s+)?(name|id):/.test(lines[j]); j--) {
      const idm = /^\s*(?:-\s+)?id:\s*(\S+)/.exec(lines[j]);
      if (idm) id = idm[1];
    }
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim() || /^\s*#/.test(l)) continue;
      const keyCol = l.search(/\S/);
      if (keyCol < col || (/^\s*-\s/.test(l) && keyCol <= col)) break;
      const idm = /^\s*id:\s*(\S+)/.exec(l);
      if (idm && keyCol === col) id = idm[1];
      if (keyCol === col && /^\s*with:\s*$/.test(l)) {
        withCol = null;
        continue;
      }
      const km = /^(\s*)([A-Za-z0-9_.-]+):/.exec(l);
      if (km && keyCol > col) {
        if (withCol === null) withCol = keyCol;
        if (keyCol === withCol) inputs.push(km[2]);
      }
    }
    const outputsUsed = [];
    if (id) {
      const re = new RegExp(
        `steps\\.${id.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\.outputs\\.([A-Za-z0-9_-]+)`,
        'g',
      );
      for (const m of text.matchAll(re)) outputsUsed.push(m[1]);
    }
    const list = usage.get(um[2]) ?? [];
    list.push({ file: wf, job, inputs, outputsUsed: [...new Set(outputsUsed)] });
    usage.set(um[2], list);
  }
}

// ---------- 3. The action's contract at a SHA ----------
function parseActionYml(text) {
  const out = { inputs: {}, outputs: [], runs: {}, steps: 0 };
  if (!text) return null;
  let section = null;
  let childIndent = null;
  let current = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line || /^\s*#/.test(line)) continue;
    const m = /^(\s*)(-\s+)?([^\s:#][^:]*?):(.*)$/.exec(line);
    if (!m) continue;
    const indent = m[1].length + (m[2] ? m[2].length : 0);
    const key = m[3].trim();
    const rest = m[4].trim();
    if (m[1].length === 0 && !m[2]) {
      section = key;
      childIndent = null;
      current = null;
      continue;
    }
    if (section === 'inputs' || section === 'outputs') {
      if (childIndent === null) childIndent = indent;
      if (indent === childIndent && !m[2]) {
        current = key;
        if (section === 'inputs') out.inputs[key] = {};
        else out.outputs.push(key);
      } else if (
        section === 'inputs' &&
        current &&
        indent > childIndent &&
        ['required', 'default', 'deprecationMessage'].includes(key)
      ) {
        out.inputs[current][key] = rest.replace(/^['"]|['"]$/g, '');
      }
    } else if (section === 'runs') {
      if (childIndent === null) childIndent = indent;
      if (
        indent === childIndent &&
        !m[2] &&
        ['using', 'main', 'pre', 'post', 'pre-if', 'post-if', 'image', 'entrypoint'].includes(key)
      ) {
        out.runs[key] = rest.replace(/^['"]|['"]$/g, '');
      }
      if ((m[2] && key === 'uses') || (m[2] && key === 'run') || (m[2] && key === 'name') || (m[2] && key === 'shell'))
        out.steps++;
    }
  }
  return out;
}

// ---------- 4. Facts per action ----------
const report = [];
for (const [action, ch] of changes) {
  const [owner, repo, ...sub] = action.split('/');
  const subpath = sub.join('/');
  const r = { action, old: ch.old, new: ch.new, flags: [], notes: [] };
  if (!ch.old || !ch.new) {
    r.flags.push('the diff adds or removes this action rather than bumping it; review by hand');
    report.push(r);
    continue;
  }
  if (!/^[0-9a-f]{40}$/.test(ch.new.sha)) r.flags.push(`new ref \`${ch.new.sha}\` is not a 40-character SHA`);
  if (!ch.new.ver) r.flags.push('no version comment on the new pin');

  // Tag -> commit, dereferencing annotated tags.
  const tag = ch.new.ver;
  if (tag) {
    let ref = ghJson(`repos/${owner}/${repo}/git/ref/tags/${tag}`);
    let tagSha = ref?.object?.sha;
    if (ref?.object?.type === 'tag') {
      const t = ghJson(`repos/${owner}/${repo}/git/tags/${tagSha}`);
      tagSha = t?.object?.sha ?? tagSha;
      r.tagType = 'annotated';
    } else r.tagType = ref?.object ? 'lightweight' : 'missing';
    r.tagSha = tagSha;
    if (!tagSha) r.flags.push(`tag ${tag} does not exist in ${owner}/${repo} (${ref?.__error ?? 'no object'})`);
    else if (tagSha !== ch.new.sha) r.flags.push(`tag ${tag} points at ${tagSha}, not the pinned ${ch.new.sha}`);
    const rel = ghJson(`repos/${owner}/${repo}/releases/tags/${tag}`);
    if (rel && !rel.__error) {
      r.release = {
        published_at: rel.published_at,
        draft: rel.draft,
        prerelease: rel.prerelease,
        name: rel.name,
        body: rel.body ?? '',
      };
      const ageDays = (Date.now() - Date.parse(rel.published_at)) / 86400000;
      r.release.ageDays = Math.floor(ageDays);
      if (ageDays < 7)
        r.flags.push(
          `release ${tag} is only ${ageDays.toFixed(1)} days old; the 7-day cooldown should have held it back`,
        );
      if (rel.prerelease) r.flags.push(`release ${tag} is marked prerelease`);
    } else r.notes.push(`no GitHub release for tag ${tag} (${rel?.__error ?? 'not found'}); tag only`);
  }
  // The commit itself.
  const commit = ghJson(`repos/${owner}/${repo}/commits/${ch.new.sha}`);
  if (commit && !commit.__error) {
    r.commit = {
      date: commit.commit?.committer?.date,
      author: commit.author?.login ?? commit.commit?.author?.name,
      verified: commit.commit?.verification?.verified ?? null,
      message: (commit.commit?.message ?? '').split('\n')[0],
    };
    if (r.release?.published_at && Date.parse(r.commit.date) > Date.parse(r.release.published_at) + 60000) {
      r.flags.push(
        `commit ${ch.new.sha.slice(0, 7)} is dated after release ${tag} was published; the tag may have been moved`,
      );
    }
  } else r.flags.push(`commit ${ch.new.sha} not found in ${owner}/${repo} (${commit?.__error})`);
  const repoInfo = ghJson(`repos/${owner}/${repo}`);
  const defaultBranch = repoInfo?.default_branch;
  if (defaultBranch) {
    const cmp = ghJson(`repos/${owner}/${repo}/compare/${defaultBranch}...${ch.new.sha}`);
    r.onDefaultBranch = cmp?.status ? cmp.status === 'behind' || cmp.status === 'identical' : null;
    r.defaultBranch = defaultBranch;
    if (r.onDefaultBranch === false)
      r.notes.push(
        `commit is not on ${defaultBranch} (compare status: ${cmp.status}); some projects release from a branch, confirm which`,
      );
  }
  // Contract diff.
  // Subpath actions (owner/repo/dir) keep their action.yml in the subdirectory.
  const contractAt = (sha) => {
    for (const name of ['action.yml', 'action.yaml']) {
      const p = subpath ? `${subpath}/${name}` : name;
      const x = ghJson(`repos/${owner}/${repo}/contents/${p}?ref=${sha}`);
      if (x && x.content) return parseActionYml(Buffer.from(x.content, 'base64').toString('utf8'));
    }
    return null;
  };
  const oldC = contractAt(ch.old.sha);
  const newC = contractAt(ch.new.sha);
  r.contract = { old: oldC, new: newC };
  if (!oldC || !newC) r.flags.push('could not read action.yml at one of the SHAs; the input contract is unverified');
  else {
    const oi = Object.keys(oldC.inputs).sort(),
      ni = Object.keys(newC.inputs).sort();
    r.inputsAdded = ni.filter((k) => !oi.includes(k));
    r.inputsRemoved = oi.filter((k) => !ni.includes(k));
    r.inputsNowRequired = ni.filter(
      (k) => newC.inputs[k].required === 'true' && oldC.inputs[k] && oldC.inputs[k].required !== 'true',
    );
    r.inputsDeprecated = ni.filter(
      (k) => newC.inputs[k].deprecationMessage && !(oldC.inputs[k] || {}).deprecationMessage,
    );
    r.defaultsChanged = ni
      .filter((k) => oi.includes(k) && (oldC.inputs[k].default ?? '') !== (newC.inputs[k].default ?? ''))
      .map(
        (k) =>
          `${k}: ${JSON.stringify(oldC.inputs[k].default ?? '')} -> ${JSON.stringify(newC.inputs[k].default ?? '')}`,
      );
    r.outputsRemoved = oldC.outputs.filter((k) => !newC.outputs.includes(k));
    r.outputsAdded = newC.outputs.filter((k) => !oldC.outputs.includes(k));
    r.runtimeChanged = JSON.stringify(oldC.runs) !== JSON.stringify(newC.runs);
    if (oldC.runs.using !== newC.runs.using)
      r.flags.push(`runs.using changed ${oldC.runs.using} -> ${newC.runs.using}`);
    for (const k of ['pre', 'post', 'main', 'entrypoint', 'image']) {
      if ((oldC.runs[k] ?? '') !== (newC.runs[k] ?? ''))
        r.flags.push(
          `runs.${k} changed ${JSON.stringify(oldC.runs[k] ?? '')} -> ${JSON.stringify(newC.runs[k] ?? '')}`,
        );
    }
    // What this repo passes.
    const used = usage.get(action) ?? [];
    const passed = new Set(used.flatMap((u) => u.inputs));
    const outUsed = new Set(used.flatMap((u) => u.outputsUsed));
    r.passedInputs = [...passed].sort();
    r.usedOutputs = [...outUsed].sort();
    r.passedButRemoved = [...passed].filter((k) => r.inputsRemoved.includes(k));
    r.passedButDeprecated = [...passed].filter((k) => r.inputsDeprecated.includes(k));
    r.passedWithNewDefault = r.defaultsChanged.filter((d) => !passed.has(d.split(':')[0]));
    r.requiredNotPassed = r.inputsNowRequired.filter((k) => !passed.has(k));
    r.usedOutputRemoved = [...outUsed].filter((k) => r.outputsRemoved.includes(k));
    if (r.passedButRemoved.length)
      r.flags.push(`inputs this repo passes were removed: ${r.passedButRemoved.join(', ')}`);
    if (r.requiredNotPassed.length)
      r.flags.push(`inputs now required that this repo does not pass: ${r.requiredNotPassed.join(', ')}`);
    if (r.usedOutputRemoved.length)
      r.flags.push(`outputs this repo reads were removed: ${r.usedOutputRemoved.join(', ')}`);
    if (r.passedButDeprecated.length)
      r.notes.push(`inputs this repo passes are now deprecated: ${r.passedButDeprecated.join(', ')}`);
    if (r.passedWithNewDefault.length)
      r.notes.push(`defaults changed for inputs this repo leaves unset: ${r.passedWithNewDefault.join('; ')}`);
  }
  r.usage = usage.get(action) ?? [];
  // Files changed between the SHAs.
  const cmp2 = ghJson(`repos/${owner}/${repo}/compare/${ch.old.sha}...${ch.new.sha}`);
  if (cmp2 && !cmp2.__error) {
    r.compare = {
      commits: cmp2.total_commits,
      files: (cmp2.files ?? []).map((f) => `${f.status[0]} ${f.filename} (+${f.additions}/-${f.deletions})`),
    };
    const names = (cmp2.files ?? []).map((f) => f.filename);
    const dist = names.filter(
      (n) => /^dist\//.test(n) || (/\.(min\.)?js$/.test(n) && !/^(src|__tests__|test)\//.test(n)),
    );
    const src = names.filter((n) => /^src\//.test(n));
    const pkg = names.some((n) => /^package(-lock)?\.json$/.test(n));
    if (dist.length && !src.length && pkg)
      r.notes.push(
        "dist changed with no src change but package.json or the lockfile changed too: a dependency rebuild; the new code is the dependency's, so check what moved in package.json",
      );
    else if (dist.length && !src.length)
      r.flags.push(
        'the compare changes built output (dist) with no src or package.json change; read the dist diff before trusting it',
      );
    const ay = (cmp2.files ?? []).find(
      (f) => /^action\.ya?ml$/.test(f.filename) || (subpath && f.filename === `${subpath}/action.yml`),
    );
    if (ay) {
      const patchLines = (ay.patch ?? '').split('\n');
      r.actionYmlPatch = patchLines.length <= 80 ? ay.patch : null;
      r.notes.push(
        `action.yml changed between the SHAs (+${ay.additions}/-${ay.deletions})${r.actionYmlPatch ? '; patch below' : '; too large to print, read the compare'}`,
      );
    }
    if (names.some((n) => /\.(sh|ps1)$/.test(n)))
      r.notes.push(`shell scripts changed: ${names.filter((n) => /\.(sh|ps1)$/.test(n)).join(', ')}`);
    if (cmp2.total_commits > 250) r.notes.push('compare is truncated at 250 commits; the file list may be incomplete');
  } else r.notes.push(`could not compare ${ch.old.sha.slice(0, 7)}...${ch.new.sha.slice(0, 7)} (${cmp2?.__error})`);
  // Major?
  const major = (v) => (/^v?(\d+)/.exec(v ?? '') ?? [])[1];
  r.majorBump = major(ch.old.ver) && major(ch.new.ver) && major(ch.old.ver) !== major(ch.new.ver);
  report.push(r);
}

// ---------- 5. Fleet ----------
const fleet = {};
if (existsSync(fleetDir)) {
  for (const repoDir of readdirSync(fleetDir)) {
    const wfDir = join(fleetDir, repoDir, '.github', 'workflows');
    if (!existsSync(wfDir) || !statSync(wfDir).isDirectory()) continue;
    for (const f of readdirSync(wfDir)) {
      if (!/\.ya?ml$/.test(f)) continue;
      const text = readFileSync(join(wfDir, f), 'utf8');
      for (const m of text.matchAll(/uses:\s*([^@\s]+)@([^\s#]+)\s*(?:#\s*(\S+))?/g)) {
        if (!changes.has(m[1])) continue;
        fleet[m[1]] ??= {};
        fleet[m[1]][repoDir] ??= new Set();
        fleet[m[1]][repoDir].add(`${m[2].slice(0, 7)}${m[3] ? ` # ${m[3]}` : ''}`);
      }
    }
  }
}

// ---------- 6. Output ----------
if (asJson) {
  const plain = JSON.parse(
    JSON.stringify({ pr: prInfo, actions: report, fleet }, (k, v) => (v instanceof Set ? [...v] : v)),
  );
  console.log(JSON.stringify(plain, null, 2));
  process.exit(0);
}
const out = [];
out.push(`# Actions bumped by PR #${pr}: ${prInfo.title}`);
out.push('');
out.push('| action | old | new | major | tag -> SHA | release age | on default | runtime |');
out.push('|---|---|---|---|---|---|---|---|');
for (const r of report) {
  const o = r.old ? `${r.old.sha.slice(0, 7)} ${r.old.ver}` : '(none)';
  const n = r.new ? `${r.new.sha.slice(0, 7)} ${r.new.ver}` : '(none)';
  const tagOk = r.tagSha ? (r.tagSha === r.new?.sha ? 'matches' : 'MISMATCH') : '?';
  const age = r.release ? `${r.release.ageDays} d` : 'no release';
  const onDef =
    r.onDefaultBranch === null || r.onDefaultBranch === undefined
      ? '?'
      : r.onDefaultBranch
        ? `yes (${r.defaultBranch})`
        : 'no';
  const rt =
    r.contract?.old && r.contract?.new
      ? `${r.contract.old.runs.using ?? '?'} -> ${r.contract.new.runs.using ?? '?'}`
      : '?';
  out.push(`| ${r.action} | ${o} | ${n} | ${r.majorBump ? 'yes' : 'no'} | ${tagOk} | ${age} | ${onDef} | ${rt} |`);
}
for (const r of report) {
  out.push('');
  out.push(`## ${r.action}`);
  if (r.commit)
    out.push(
      `- commit: ${r.commit.date} by ${r.commit.author}, signature ${r.commit.verified ? 'verified' : 'unverified'}: ${r.commit.message}`,
    );
  if (r.release)
    out.push(
      `- release ${r.new.ver}: ${r.release.name ?? ''} published ${r.release.published_at}${r.release.prerelease ? ' (prerelease)' : ''}`,
    );
  if (r.contract?.old && r.contract?.new) {
    const c = r.contract;
    out.push(
      `- inputs: ${Object.keys(c.old.inputs).length} -> ${Object.keys(c.new.inputs).length}` +
        (r.inputsAdded.length ? `; added ${r.inputsAdded.join(', ')}` : '') +
        (r.inputsRemoved.length ? `; removed ${r.inputsRemoved.join(', ')}` : '') +
        (r.inputsNowRequired.length ? `; now required ${r.inputsNowRequired.join(', ')}` : '') +
        (r.inputsDeprecated.length ? `; newly deprecated ${r.inputsDeprecated.join(', ')}` : '') +
        (!r.inputsAdded.length && !r.inputsRemoved.length && !r.inputsNowRequired.length
          ? '; input set unchanged'
          : ''),
    );
    if (r.defaultsChanged.length) out.push(`- defaults changed: ${r.defaultsChanged.join('; ')}`);
    out.push(
      `- outputs: ${c.old.outputs.length} -> ${c.new.outputs.length}` +
        (r.outputsAdded.length ? `; added ${r.outputsAdded.join(', ')}` : '') +
        (r.outputsRemoved.length ? `; removed ${r.outputsRemoved.join(', ')}` : '') +
        (!r.outputsAdded.length && !r.outputsRemoved.length ? '; unchanged' : ''),
    );
    out.push(
      `- runs: ${JSON.stringify(c.old.runs)} -> ${JSON.stringify(c.new.runs)}${r.runtimeChanged ? '' : ' (unchanged)'}`,
    );
    out.push(
      `- this repo passes: ${r.passedInputs.length ? r.passedInputs.join(', ') : '(no inputs)'}; reads outputs: ${r.usedOutputs.length ? r.usedOutputs.join(', ') : '(none)'}`,
    );
  }
  if (r.usage?.length) {
    for (const u of r.usage)
      out.push(
        `  - ${u.file} job ${u.job}: with ${u.inputs.length ? u.inputs.join(', ') : '(none)'}${u.outputsUsed.length ? `; outputs ${u.outputsUsed.join(', ')}` : ''}`,
      );
  }
  if (r.compare) {
    out.push(
      `- compare ${r.old.sha.slice(0, 7)}...${r.new.sha.slice(0, 7)}: ${r.compare.commits} commits, ${r.compare.files.length} files`,
    );
    for (const f of r.compare.files.slice(0, 40)) out.push(`  - ${f}`);
    if (r.compare.files.length > 40) out.push(`  - ... ${r.compare.files.length - 40} more`);
  }
  if (r.actionYmlPatch) {
    out.push('- action.yml patch:');
    for (const l of r.actionYmlPatch.split('\n')) out.push(`    ${l}`);
  }
  if (r.majorBump && r.release?.body) {
    out.push(`- release notes for ${r.new.ver} (major):`);
    for (const l of r.release.body.split('\n').slice(0, 60)) out.push(`    ${l}`);
  }
  for (const f of r.flags) out.push(`- FLAG: ${f}`);
  for (const n of r.notes) out.push(`- note: ${n}`);
  if (!r.flags.length) out.push('- no flags');
}
out.push('');
out.push(`## Fleet (${fleetDir})`);
for (const [action, repos] of Object.entries(fleet)) {
  out.push(`- ${action}:`);
  for (const [repoDir, pins] of Object.entries(repos)) out.push(`  - ${repoDir}: ${[...pins].join(' | ')}`);
}
if (!Object.keys(fleet).length) out.push('- no other repo under the fleet dir uses these actions');
console.log(out.join('\n'));
