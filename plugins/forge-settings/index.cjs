'use strict';
/**
 * Settings of the forge, checked and applied from the Security screen of Corral (Protection card), for one repository
 * or the whole fleet. What Corral's conformity checks in the files, this plugin checks on the forge: merge settings,
 * Dependabot alerts and security updates, secret scanning and push protection, private vulnerability reporting, a
 * ruleset on the default branch (pull request and approvals), protected version tags, the token of the workflows.
 *
 * GitHub through gh, GitLab through glab (its own subset), from the origin of each repository. Nothing is changed
 * without a confirmation that says what will change; a setting the plan of the organization does not allow is reported,
 * not forced. Settings of corral.env adjust the policy:
 *   FORGE_POLICY_APPROVALS   approvals required on the default branch (default 1)
 *   FORGE_POLICY_SKIP        checks to leave out, comma-separated (ids of the table, e.g. wiki,auto-merge)
 */

// ---- forge access ---------------------------------------------------------------------------------------------------
async function sh(corral, program, args, input) {
  const r = await corral.exec(program, args, { timeout: 60000, ...(input !== undefined ? { input } : {}) });
  if (r.code === 127) throw new Error(program === 'gh' ? 'GitHub CLI not found: install it (https://cli.github.com) and run gh auth login.' : 'glab not found: install it (https://gitlab.com/gitlab-org/cli) and run glab auth login.');
  return r;
}
const json = (r) => { if (r.code) return null; try { return r.stdout?.trim() ? JSON.parse(r.stdout) : null; } catch { return null; } };
const why = (r) => (r.stderr || r.stdout || '').trim().split('\n')[0] || `exit ${r.code}`;

async function where(corral, repo) {
  if (!repo) throw new Error('Choose a repository.');
  const r = (await corral.fleet()).find((x) => x.name === repo);
  if (!r?.cloned) throw new Error(`${repo}: not cloned.`);
  const o = (await corral.exec('git', ['remote', 'get-url', 'origin'], { cwd: r.dir, timeout: 15000 })).stdout.trim();
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/]+@)([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/.exec(o);
  if (!m) throw new Error(`${repo}: origin ${o || '(none)'} is not a forge address.`);
  const host = m[1].toLowerCase();
  if (host === 'github.com' || host.endsWith('.ghe.com')) return { kind: 'github', host, slug: m[2], repo };
  if (host.includes('gitlab')) return { kind: 'gitlab', host, slug: m[2], repo };
  throw new Error(`${repo}: ${host} is neither GitHub nor GitLab.`);
}
const gh = (corral, w, path, { method = 'GET', body } = {}) => sh(corral, 'gh', ['api', ...(w.host !== 'github.com' ? ['--hostname', w.host] : []), '-X', method, ...(body ? ['--input', '-'] : []), path], body ? JSON.stringify(body) : undefined);
const glab = (corral, w, path, { method = 'GET', fields = {} } = {}) => sh(corral, 'glab', ['api', ...(w.host !== 'gitlab.com' ? ['--hostname', w.host] : []), '-X', method, path, ...Object.entries(fields).flatMap(([k, v]) => ['-f', `${k}=${v}`])]);

// ---- the policy -----------------------------------------------------------------------------------------------------
const RULESET_NAME = 'Branch protection (Corral)';
const TAGS_NAME = 'Version tags (Corral)';
const ruleset = (approvals) => ({
  name: RULESET_NAME, target: 'branch', enforcement: 'active',
  conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
  rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'pull_request', parameters: { required_approving_review_count: approvals, dismiss_stale_reviews_on_push: true, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: true } }],
  bypass_actors: [{ actor_id: null, actor_type: 'OrganizationAdmin', bypass_mode: 'always' }],
});
const tagRuleset = () => ({
  name: TAGS_NAME, target: 'tag', enforcement: 'active',
  conditions: { ref_name: { include: ['refs/tags/v*', 'refs/tags/@*'], exclude: [] } },
  rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'update' }],
  bypass_actors: [{ actor_id: null, actor_type: 'OrganizationAdmin', bypass_mode: 'always' }],
});

/** The checks of GitHub: { id, label, why, current, expected, ok, apply? } from one read of the settings. */
async function githubChecks(corral, w, approvals) {
  const repo = json(await gh(corral, w, `repos/${w.slug}`));
  if (!repo) throw new Error(`${w.repo}: the repository cannot be read on ${w.host} (gh auth status?)`);
  const sa = repo.security_and_analysis || {};
  const on = (x) => sa[x]?.status === 'enabled';
  const isPublic = repo.visibility === 'public';
  const alerts = await gh(corral, w, `repos/${w.slug}/vulnerability-alerts`);
  const pvrRes = await gh(corral, w, `repos/${w.slug}/private-vulnerability-reporting`);
  const pvr = json(pvrRes);
  const tokenRes = await gh(corral, w, `repos/${w.slug}/actions/permissions/workflow`);
  const token = json(tokenRes);
  const rulesets = json(await gh(corral, w, `repos/${w.slug}/rulesets?includes_parents=true`)) || [];
  const details = [];
  for (const r of rulesets.filter((x) => x.enforcement === 'active')) { const d = json(await gh(corral, w, `repos/${w.slug}/rulesets/${r.id}`)); if (d) details.push(d); }
  const branchRule = details.find((d) => d.target === 'branch' && (d.conditions?.ref_name?.include || []).some((x) => x === '~DEFAULT_BRANCH' || x === `refs/heads/${repo.default_branch}` || x === '~ALL') && d.rules.some((r) => r.type === 'pull_request'));
  const reviews = branchRule ? Math.max(...branchRule.rules.filter((r) => r.type === 'pull_request').map((r) => r.parameters?.required_approving_review_count ?? 0)) : 0;
  const tagRule = details.find((d) => d.target === 'tag' && d.rules.some((r) => r.type === 'deletion'));
  const patch = (body) => () => gh(corral, w, `repos/${w.slug}`, { method: 'PATCH', body });
  return [
    { id: 'branch-ruleset', label: 'Pull request and approvals on the default branch', why: 'nothing reaches the default branch without a reviewed pull request; no deletion, no force push', current: branchRule ? `${branchRule.name}: ${reviews} approval(s)` : 'none', expected: `a ruleset, ${approvals} approval(s)`, ok: !!branchRule && reviews >= approvals,
      apply: branchRule ? () => gh(corral, w, `repos/${w.slug}/rulesets/${branchRule.id}`, { method: 'PUT', body: { rules: branchRule.rules.map((r) => (r.type === 'pull_request' ? { ...r, parameters: { ...r.parameters, required_approving_review_count: approvals } } : r)) } }) : () => gh(corral, w, `repos/${w.slug}/rulesets`, { method: 'POST', body: ruleset(approvals) }) },
    { id: 'tag-ruleset', label: 'Protected version tags', why: 'a published version (v*, @scope/name@*) cannot be moved or deleted', current: tagRule ? tagRule.name : 'none', expected: 'a tag ruleset', ok: !!tagRule, apply: () => gh(corral, w, `repos/${w.slug}/rulesets`, { method: 'POST', body: tagRuleset() }) },
    { id: 'alerts', label: 'Dependabot alerts', why: 'known vulnerabilities of the dependencies are reported', current: alerts.code === 0 ? 'on' : /404|not enabled/i.test(why(alerts)) ? 'off' : `unknown (${why(alerts)})`, expected: 'on', ok: alerts.code === 0, unknown: alerts.code !== 0 && !/404|not enabled/i.test(why(alerts)), apply: () => gh(corral, w, `repos/${w.slug}/vulnerability-alerts`, { method: 'PUT' }) },
    { id: 'security-updates', label: 'Dependabot security updates', why: 'a pull request is opened for each vulnerable dependency', current: on('dependabot_security_updates') ? 'on' : 'off', expected: 'on', ok: on('dependabot_security_updates'), apply: () => gh(corral, w, `repos/${w.slug}/automated-security-fixes`, { method: 'PUT' }) },
    { id: 'secret-scanning', label: 'Secret scanning', why: 'committed credentials are reported by the forge', current: on('secret_scanning') ? 'on' : sa.secret_scanning ? 'off' : 'not available on this plan', expected: 'on', ok: on('secret_scanning'), note: !isPublic && !sa.secret_scanning ? 'private repositories need GitHub Secret Protection' : '', apply: patch({ security_and_analysis: { secret_scanning: { status: 'enabled' } } }) },
    { id: 'push-protection', label: 'Push protection', why: 'a push that contains a credential is refused', current: on('secret_scanning_push_protection') ? 'on' : 'off', expected: 'on', ok: on('secret_scanning_push_protection'), apply: patch({ security_and_analysis: { secret_scanning_push_protection: { status: 'enabled' } } }) },
    ...(isPublic ? [{ id: 'vulnerability-reporting', label: 'Private vulnerability reporting', why: 'anyone can report a flaw privately (SECURITY.md points to it)', current: pvr ? (pvr.enabled ? 'on' : 'off') : `unknown (${why(pvrRes)})`, expected: 'on', ok: !!pvr?.enabled, unknown: !pvr, apply: () => gh(corral, w, `repos/${w.slug}/private-vulnerability-reporting`, { method: 'PUT' }) }] : []),
    { id: 'workflow-token', label: 'Token of the workflows', why: 'read-only by default (each job asks for more); allowed to open pull requests, as the repairs of Corral do', current: token ? `${token.default_workflow_permissions}${token.can_approve_pull_request_reviews ? ', may open pull requests' : ''}` : `unknown (${why(tokenRes)})`, expected: 'read, may open pull requests', ok: token?.default_workflow_permissions === 'read' && token?.can_approve_pull_request_reviews === true, unknown: !token, apply: () => gh(corral, w, `repos/${w.slug}/actions/permissions/workflow`, { method: 'PUT', body: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: true } }) },
    { id: 'delete-branch', label: 'Delete branches after merge', why: 'merged branches do not pile up', current: repo.delete_branch_on_merge ? 'on' : 'off', expected: 'on', ok: !!repo.delete_branch_on_merge, apply: patch({ delete_branch_on_merge: true }) },
    { id: 'auto-merge', label: 'Auto-merge allowed', why: 'a pull request merges itself once reviewed and green', current: repo.allow_auto_merge ? 'on' : 'off', expected: 'on', ok: !!repo.allow_auto_merge, apply: patch({ allow_auto_merge: true }) },
    { id: 'squash', label: 'Squash merge, titled by the pull request', why: 'one commit per pull request, with a conventional title, as the releases read them', current: repo.allow_squash_merge ? `on, ${repo.squash_merge_commit_title === 'PR_TITLE' ? 'pull request title' : 'commit title'}` : 'off', expected: 'on, pull request title', ok: !!repo.allow_squash_merge && repo.squash_merge_commit_title === 'PR_TITLE', apply: patch({ allow_squash_merge: true, squash_merge_commit_title: 'PR_TITLE', squash_merge_commit_message: 'PR_BODY' }) },
    { id: 'wiki', label: 'Wiki off', why: 'the documentation lives in the repository (documentation/, Corral documents)', current: repo.has_wiki ? 'on' : 'off', expected: 'off', ok: !repo.has_wiki, apply: patch({ has_wiki: false }) },
    { id: 'description', label: 'Description and topics', why: 'the repository is found and understood on the forge', current: `${repo.description ? 'description' : 'no description'}, ${(repo.topics || []).length} topic(s)`, expected: 'a description and a topic', ok: !!repo.description && (repo.topics || []).length > 0,
      fields: [{ id: 'description', label: 'Description', value: repo.description || '' }, { id: 'topics', label: 'Topics (comma-separated)', value: (repo.topics || []).join(', ') }],
      apply: async (a) => { const r1 = await gh(corral, w, `repos/${w.slug}`, { method: 'PATCH', body: { description: a.description || repo.description || '' } }); if (r1.code) return r1; const names = String(a.topics || '').split(',').map((x) => x.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-')).filter(Boolean); return names.length ? gh(corral, w, `repos/${w.slug}/topics`, { method: 'PUT', body: { names } }) : r1; } },
  ];
}

/** The checks of GitLab: the settings of the project, the protected default branch and version tags. */
async function gitlabChecks(corral, w, approvals) {
  const p = `projects/${encodeURIComponent(w.slug)}`;
  const proj = json(await glab(corral, w, p));
  if (!proj) throw new Error(`${w.repo}: the project cannot be read on ${w.host} (glab auth status?)`);
  const branch = json(await glab(corral, w, `${p}/protected_branches/${encodeURIComponent(proj.default_branch)}`));
  const tags = json(await glab(corral, w, `${p}/protected_tags`)) || [];
  const set = (fields) => () => glab(corral, w, p, { method: 'PUT', fields });
  const noPush = branch && (branch.push_access_levels || []).every((x) => x.access_level === 0) && !branch.allow_force_push;
  return [
    { id: 'branch-ruleset', label: 'Protected default branch', why: 'no push and no force push on the default branch: changes come through merge requests', current: branch ? (noPush ? 'merge requests only' : 'protected, pushes allowed') : 'not protected', expected: 'merge requests only', ok: !!noPush,
      apply: async () => { if (branch) await glab(corral, w, `${p}/protected_branches/${encodeURIComponent(proj.default_branch)}`, { method: 'DELETE' }); return glab(corral, w, `${p}/protected_branches`, { method: 'POST', fields: { name: proj.default_branch, push_access_level: 0, merge_access_level: 30, allow_force_push: false } }); } },
    { id: 'approvals', label: 'Approvals before merge', why: 'a merge request is reviewed before it lands', current: String(proj.approvals_before_merge ?? 0), expected: String(approvals), ok: (proj.approvals_before_merge ?? 0) >= approvals, note: 'needs GitLab Premium', apply: set({ approvals_before_merge: approvals }) },
    { id: 'tag-ruleset', label: 'Protected version tags', why: 'a published version cannot be moved or deleted', current: tags.some((t) => t.name === 'v*') ? 'v*' : 'none', expected: 'v*', ok: tags.some((t) => t.name === 'v*'), apply: () => glab(corral, w, `${p}/protected_tags`, { method: 'POST', fields: { name: 'v*', create_access_level: 40 } }) },
    { id: 'pipeline-required', label: 'Pipeline must succeed', why: 'nothing merges on a red pipeline', current: proj.only_allow_merge_if_pipeline_succeeds ? 'on' : 'off', expected: 'on', ok: !!proj.only_allow_merge_if_pipeline_succeeds, apply: set({ only_allow_merge_if_pipeline_succeeds: true }) },
    { id: 'threads-resolved', label: 'Threads resolved before merge', why: 'every remark of the review is answered', current: proj.only_allow_merge_if_all_discussions_are_resolved ? 'on' : 'off', expected: 'on', ok: !!proj.only_allow_merge_if_all_discussions_are_resolved, apply: set({ only_allow_merge_if_all_discussions_are_resolved: true }) },
    { id: 'delete-branch', label: 'Delete branches after merge', why: 'merged branches do not pile up', current: proj.remove_source_branch_after_merge ? 'on' : 'off', expected: 'on', ok: !!proj.remove_source_branch_after_merge, apply: set({ remove_source_branch_after_merge: true }) },
    { id: 'squash', label: 'Squash by default', why: 'one commit per merge request', current: proj.squash_option || 'default_off', expected: 'default_on', ok: ['default_on', 'always'].includes(proj.squash_option), apply: set({ squash_option: 'default_on' }) },
    { id: 'wiki', label: 'Wiki off', why: 'the documentation lives in the repository', current: proj.wiki_enabled ? 'on' : 'off', expected: 'off', ok: !proj.wiki_enabled, apply: set({ wiki_enabled: false }) },
  ];
}

async function policy(corral) {
  const approvals = Math.max(0, Number(await corral.env('FORGE_POLICY_APPROVALS')) || 1);
  const skip = new Set(String((await corral.env('FORGE_POLICY_SKIP')) || '').split(',').map((x) => x.trim()).filter(Boolean));
  return { approvals, skip };
}
async function checksOf(corral, repo) {
  const w = await where(corral, repo);
  const { approvals, skip } = await policy(corral);
  const list = await (w.kind === 'github' ? githubChecks : gitlabChecks)(corral, w, approvals);
  return { w, list: list.filter((c) => !skip.has(c.id)), skipped: [...skip] };
}

// ---- views ----------------------------------------------------------------------------------------------------------
function repoView(w, list, notes = []) {
  const bad = list.filter((c) => !c.ok && !c.unknown);
  return {
    view: {
      kind: 'table', icon: 'shield', title: `Forge settings of ${w.repo}`, repo: w.repo, select: true,
      notes: [`${w.host}/${w.slug}`, bad.length ? `${bad.length} to fix` : 'all conform', ...notes],
      columns: [{ id: 'label', label: 'Setting' }, { id: 'state', label: 'State', state: true }, { id: 'current', label: 'Now' }, { id: 'expected', label: 'Expected' }, { id: 'why', label: 'Why' }],
      rows: list.map((c) => ({
        id: c.id, tone: c.ok ? 'ok' : c.unknown ? 'warn' : 'bad',
        cells: { label: c.label, state: c.ok ? 'conform' : c.unknown ? 'unknown' : 'to fix', current: c.current + (c.note ? ` (${c.note})` : ''), expected: c.expected, why: c.why },
        actions: !c.ok && c.apply ? [{ label: 'Apply', icon: 'check', command: 'apply', ...(c.fields ? { fields: c.fields } : {}), confirm: `${c.label} on ${w.host}/${w.slug}: ${c.current} → ${c.expected}.` }] : [],
      })),
      actions: [
        { label: 'Apply', icon: 'check', command: 'apply', selection: true, kind: 'primary', confirm: `Apply the {n} selected settings on ${w.host}/${w.slug}? Each change is made on the forge; those already conform are left as they are.` },
        { label: 'Refresh', icon: 'refresh', command: 'check' },
      ],
      empty: 'No setting to check.',
      foot: 'Select the settings to apply, or apply one from its row. FORGE_POLICY_APPROVALS and FORGE_POLICY_SKIP in corral.env adjust the policy.',
    },
  };
}

async function applyChecks(corral, repo, ids, args = {}) {
  const { w, list } = await checksOf(corral, repo);
  const done = [], failed = [];
  for (const c of list.filter((x) => ids.includes(x.id) && !x.ok && x.apply)) {
    const r = await c.apply(args);
    if (r && r.code) failed.push(`${c.label}: ${why(r)}${c.note ? ` (${c.note})` : ''}`); else done.push(c.label);
  }
  for (const d of done) await corral.out(`${w.repo}: ${d} applied`, 'ok');
  for (const f of failed) await corral.out(`${w.repo}: ${f}`, 'warn');
  return { done, failed };
}

/** The choice of the repositories to check: nothing is asked of the forge yet. */
function pickView(fleet, last) {
  const known = last.filter((x) => fleet.includes(x));
  return {
    view: {
      kind: 'table', icon: 'shield', title: 'Forge settings of the fleet', repo: '', select: true,
      notes: [`${fleet.length} repositories`, 'choose the ones to check: each takes a dozen calls to the forge'],
      columns: [{ id: 'repo', label: 'Repository' }, { id: 'state', label: 'State', state: true }],
      rows: fleet.map((name) => ({ id: name, tone: '', cells: { repo: name, state: known.includes(name) ? 'checked last time' : 'not checked' }, actions: [{ label: 'Check', icon: 'search', command: 'fleet', args: { names: name } }] })),
      actions: [
        { label: 'Check the selection', icon: 'search', command: 'fleet', selection: true, kind: 'primary' },
        ...(known.length ? [{ label: `Check the last ones (${known.length})`, icon: 'refresh', command: 'fleet', args: { names: known.join(',') } }] : []),
        { label: 'Check all', icon: 'shield', command: 'fleet', args: { all: 'yes' }, confirm: `Check the ${fleet.length} repositories? It can take a few minutes.` },
      ],
      foot: 'Selected repositories in the Repositories screen are checked at once from its menu.',
    },
  };
}

module.exports = {
  async check({ repo }, corral) {
    const { w, list, skipped } = await checksOf(corral, repo);
    return repoView(w, list, skipped.length ? [`left out: ${skipped.join(', ')}`] : []);
  },

  async apply(args, corral) {
    const ids = String(args.ids || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!ids.length) throw new Error('No setting selected.');
    if (args.repo) {
      const r = await applyChecks(corral, args.repo, ids, args);
      const { w, list } = await checksOf(corral, args.repo);
      return repoView(w, list, [`${r.done.length} applied${r.failed.length ? `, ${r.failed.length} refused` : ''}`]);
    }
    // from the fleet table: ids are repositories, every setting to fix is applied
    for (const name of ids) {
      try { const { list } = await checksOf(corral, name); await applyChecks(corral, name, list.filter((c) => !c.ok).map((c) => c.id)); } catch (e) { await corral.out(`${name}: ${e.message}`, 'warn'); }
    }
    return module.exports.fleet({ names: args.names || '' }, corral);
  },

  /**
   * One setting (its id) on the whole fleet, or on the repositories named: what the others are set to is not touched.
   * Read first, then confirmed once with the repositories that change.
   */
  async one({ setting = '', names = '' }, corral) {
    const id = String(setting).trim() || 'delete-branch';
    const fleet = (await corral.fleet()).filter((r) => r.cloned && r.enabled).map((r) => r.name);
    const asked = String(names).split(',').map((x) => x.trim()).filter(Boolean);
    const rows = [], todo = [];
    let label = id;
    const row = (repo, tone, state, now = '') => rows.push({ id: repo, tone, cells: { repo, state, now }, actions: [] });
    for (const name of asked.length ? asked : fleet) {
      try {
        const { list } = await checksOf(corral, name);
        const c = list.find((x) => x.id === id);
        if (!c) { row(name, 'warn', 'no such setting here'); continue; }
        label = c.label;
        if (c.ok) row(name, 'ok', 'already set', c.current); else todo.push({ name, c });
      } catch (e) { row(name, 'warn', 'not checked', e.message); }
    }
    if (todo.length && !(await corral.confirm(`${label}: ${todo.length} repositories`, `${todo.map(({ name, c }) => `${name}: ${c.current} → ${c.expected}`).join('\n')}\n\nNothing else is changed.`))) {
      for (const { name, c } of todo) row(name, 'bad', 'to fix', c.current);
    } else {
      for (const { name, c } of todo) {
        const r = await c.apply({});
        if (r && r.code) row(name, 'bad', 'refused', why(r)); else row(name, 'ok', 'applied', c.expected);
      }
    }
    for (const r of rows) await corral.out(`${r.id}: ${r.cells.state}${r.cells.now ? ` (${r.cells.now})` : ''}`, r.tone === 'ok' ? 'ok' : 'warn');
    return { view: { kind: 'table', icon: 'shield', title: label, repo: '', notes: [`${rows.length} repositories`, `${rows.filter((r) => r.cells.state === 'applied').length} changed`], columns: [{ id: 'repo', label: 'Repository' }, { id: 'state', label: 'State', state: true }, { id: 'now', label: 'Now' }], rows } };
  },

  /**
   * The fleet: checking a repository takes a dozen calls to the forge, so nothing is checked until repositories are
   * chosen (the selection of the Repositories screen, the selection of this table, or the last ones checked).
   */
  async fleet({ names = '', ids = '', all = '' }, corral) {
    const fleet = (await corral.fleet()).filter((r) => r.cloned && r.enabled).map((r) => r.name);
    const asked = String(ids || names || '').split(',').map((x) => x.trim()).filter((x) => fleet.includes(x));
    const list = all === 'yes' ? fleet : asked;
    if (!list.length) return pickView(fleet, (await corral.storage.get('last').catch(() => null)) || []);
    await corral.storage.set('last', list).catch(() => {});
    const rows = [];
    for (const name of list) {
      try {
        const { w, list: checks } = await checksOf(corral, name);
        const bad = checks.filter((c) => !c.ok && !c.unknown);
        const unknown = checks.filter((c) => c.unknown).length;
        rows.push({ id: name, tone: bad.length ? 'bad' : unknown ? 'warn' : 'ok', cells: { repo: name, state: bad.length ? `${bad.length} to fix` : unknown ? `${unknown} unknown` : 'conform', forge: `${w.host}/${w.slug}`, todo: bad.map((c) => c.label).join(' · ') }, actions: [{ label: 'Detail', icon: 'table', command: 'check', args: { repo: name } }] });
      } catch (e) { rows.push({ id: name, tone: 'warn', cells: { repo: name, state: 'not checked', forge: '', todo: e.message }, actions: [] }); }
    }
    const bad = rows.filter((r) => r.tone === 'bad').length;
    return {
      view: {
        kind: 'table', icon: 'shield', title: 'Forge settings of the fleet', repo: '', select: true,
        notes: [`${rows.length} repositories`, `${bad} to fix`],
        columns: [{ id: 'repo', label: 'Repository' }, { id: 'state', label: 'State', state: true }, { id: 'forge', label: 'Forge', mono: true }, { id: 'todo', label: 'To fix' }],
        rows,
        actions: [
          { label: 'Apply', icon: 'check', command: 'apply', selection: true, kind: 'primary', args: { names: list.join(',') }, confirm: 'Apply every setting to fix on the {n} selected repositories? Each change is made on the forge.' },
          { label: 'Refresh', icon: 'refresh', command: 'fleet', args: { names: list.join(',') } },
          { label: 'Other repositories', icon: 'table', command: 'fleet', args: { names: '' } },
        ],
        foot: 'Detail opens the settings of one repository, to apply them one by one.',
      },
    };
  },
};
module.exports._test = { githubChecks, gitlabChecks, ruleset, tagRuleset };
