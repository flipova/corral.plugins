'use strict';
/**
 * The open pull requests of the ecosystem, merged in the order of repos.deps.txt.
 *
 * A pull request that uses what another repository has not merged yet fails, and its red pipeline says nothing about it:
 * merged first, what it needs turns it green. So each repository waits for the ones it needs; when they are merged, a
 * red pipeline is run again (once per merge), and what is green is merged.
 *
 * Merged with a merge commit, never squashed: the commits of the branch stay in the default branch, so a lock file of
 * another repository that names one of them still finds it after the branch is deleted. No branch is deleted here.
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BUDGET_MS = 25 * 60 * 1000;
const key = (p) => `${p.repo}#${p.number}`;

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

/** What the checks of a commit say: { state: green | red | running | none, failed: [names] }. The last run of a name counts. */
async function checksOf(corral, repo, sha) {
  const r = await corral.forge.call(repo, `/commits/${sha}/check-runs?per_page=100`).catch(() => null);
  const last = new Map();
  for (const c of [...(r?.check_runs || [])].sort((a, b) => a.id - b.id)) last.set(c.name, c);
  const all = [...last.values()];
  const failed = all.filter((c) => ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(c.conclusion)).map((c) => c.name);
  if (all.some((c) => c.status !== 'completed')) return { state: 'running', failed };
  return { state: failed.length ? 'red' : all.length ? 'green' : 'none', failed };
}

/** The open pull requests of the ecosystem, by wave: a draft and a fork are listed, never merged by the flow. */
async function openOf(corral, eco) {
  const nodes = eco.nodes.filter((n) => !n.isolated);
  const lists = await pool(nodes, 6, async (n) => {
    const list = await corral.forge.call(n.name, '/pulls?state=open&per_page=50').catch(() => null);
    return pool(Array.isArray(list) ? list : [], 3, async (p) => ({
      repo: n.name, wave: n.wave, deps: n.deps, number: p.number, title: String(p.title || '').slice(0, 120), sha: p.head?.sha || '', branch: p.head?.ref || '', url: p.html_url || '', author: p.user?.login || '',
      held: p.draft ? 'draft' : p.head?.repo && p.base?.repo && p.head.repo.full_name !== p.base.repo.full_name ? 'from a fork' : '',
      bot: p.user?.type === 'Bot' || /\[bot\]$/.test(p.user?.login || ''),
      ...(await checksOf(corral, n.name, p.head?.sha || '')),
    }));
  });
  return lists.flat();
}

const NAME = { green: 'green', red: 'failed', running: 'running', none: 'no check' };
const TONE = { green: 'ok', red: 'bad', running: 'info', none: 'warn' };

function table(prs, eco, { repo = '', state = null } = {}) {
  const open = new Set(prs.filter((p) => !p.held).map((p) => p.repo));
  const rows = [...prs].sort((a, b) => a.wave - b.wave || a.repo.localeCompare(b.repo) || a.number - b.number).map((p) => {
    const waits = p.deps.filter((d) => open.has(d));
    return {
      id: key(p), tone: TONE[p.state], url: p.url, facets: { wave: `Wave ${p.wave + 1}`, repo: p.repo, by: p.bot ? 'update bots' : 'people' },
      cells: {
        pr: { text: `${p.repo} #${p.number}`, sub: p.title },
        checks: { text: NAME[p.state], tone: TONE[p.state], sub: p.failed.slice(0, 3).join(', ') },
        order: p.held ? { text: `not merged here: ${p.held}`, tone: 'warn' } : { text: waits.length ? `after ${waits.join(', ')}` : 'first', sub: waits.length && p.state === 'red' ? 'run again once they are merged' : '' },
      },
    };
  });
  const ready = prs.filter((p) => !p.held && !p.bot);
  return {
    view: {
      kind: 'table', icon: 'pr', title: 'Pull requests in order', repo, viewKey: 'merge', select: true, group: 'wave',
      notes: [`${prs.length} open`, `${prs.filter((p) => p.state === 'green').length} green`, state ? `in progress: ${state.done.length} merged` : ''].filter(Boolean),
      columns: [{ id: 'pr', label: 'Pull request', width: 50 }, { id: 'checks', label: 'Checks', width: 22 }, { id: 'order', label: 'Order', width: 28 }],
      filters: [{ id: 'by', label: 'Opened by', options: ['people', 'update bots'].map((v) => ({ value: v, label: v })) }],
      rows,
      problems: state?.failed?.length ? [`not merged: ${state.failed.map((f) => `${f.id} (${f.why})`).join(' · ')}`] : [],
      actions: [
        ...(state && !state.over ? [{ label: 'Resume', icon: 'play', kind: 'primary', command: 'merge', args: { resume: '1' } }, { label: 'Forget it', icon: 'x', command: 'prs', args: { forget: '1' } }] : []),
        { label: 'Merge the selection in order', icon: 'pr', ...(state && !state.over ? {} : { kind: 'primary' }), command: 'merge', selection: true, confirm: 'Merge the {n} selected pull requests, each one after those of the repositories it needs? One that fails only because of them is run again once they are merged. A merge cannot be undone, only reverted. The branches stay.' },
        ...(ready.length ? [{ label: `All of ours (${ready.length})`, icon: 'pr', command: 'merge', args: { ids: ready.map(key).join(',') }, confirm: `Merge these ${ready.length} pull requests in the order of their dependencies?\n\n${ready.map(key).join('\n')}\n\nOne that is still red after what it needs is merged stays open, with what needs it.` }] : []),
        { label: 'Refresh', icon: 'refresh', command: 'prs' },
      ],
      foot: `The order is the one of repos.deps.txt (${eco.waves.length} waves). Merged with a merge commit: the commits of a branch stay in the default branch, so a lock file that names one still finds it.`,
    },
  };
}

/** Runs again the pipelines of a commit that failed; how many. */
async function again(corral, p) {
  const r = await corral.forge.call(p.repo, `/actions/runs?head_sha=${p.sha}&per_page=30`).catch(() => null);
  const last = new Map();
  for (const x of [...(r?.workflow_runs || [])].sort((a, b) => a.id - b.id)) last.set(x.workflow_id ?? x.name, x);
  let n = 0;
  for (const x of last.values()) if (x.status === 'completed' && !['success', 'skipped', 'neutral'].includes(x.conclusion)) {
    await corral.forge.call(p.repo, `/actions/runs/${x.id}/rerun-failed-jobs`, { method: 'POST' }).then(() => n++, (e) => corral.out(`${key(p)}: not run again (${String(e.message || e).slice(0, 160)})`, 'warn'));
  }
  return n;
}

module.exports = {
  async prs({ repo = '', forget = '' }, corral) {
    if (forget) await corral.storage.set('merge', null);
    const eco = await corral.ecosystem();
    if (eco.problems?.length) throw new Error('repos.deps.txt: ' + eco.problems.slice(0, 3).join(' · '));
    await corral.out('Reading the open pull requests of the ecosystem…', 'dim');
    return table(await openOf(corral, eco), eco, { repo, state: await corral.storage.get('merge') });
  },

  async merge({ ids = '', resume = '', repo = '' }, corral, { pause = 20000, budget = BUDGET_MS } = {}) {
    const started = Date.now();
    const eco = await corral.ecosystem();
    if (eco.problems?.length) throw new Error('repos.deps.txt: ' + eco.problems.slice(0, 3).join(' · '));
    const saved = resume ? await corral.storage.get('merge') : null;
    const asked = saved ? saved.asked : String(ids).split(',').map((x) => x.trim()).filter(Boolean);
    let prs = await openOf(corral, eco);
    const held = prs.filter((p) => asked.includes(key(p)) && p.held);
    for (const p of held) await corral.out(`${key(p)}: left open (${p.held})`, 'warn');
    const chosen = prs.filter((p) => asked.includes(key(p)) && !p.held);
    if (!chosen.length) { await corral.out('No open pull request to merge.', 'warn'); await corral.storage.set('merge', null); return table(prs, eco, { repo }); }
    const state = { asked, done: saved?.done || [], failed: [], ran: saved?.ran || {}, over: false };
    const keep = () => corral.storage.set('merge', state);
    const isDone = (p) => state.done.includes(key(p));
    const isFailed = (p) => state.failed.some((f) => f.id === key(p));
    // a repository waits for every chosen pull request of the ones it needs, directly or not
    const byName = Object.fromEntries(eco.nodes.map((n) => [n.name, n]));
    const needs = (name, seen = new Set()) => { for (const d of byName[name]?.deps || []) if (!seen.has(d)) { seen.add(d); needs(d, seen); } return seen; };
    const before = (p) => { const all = needs(p.repo); return chosen.filter((x) => all.has(x.repo)); };
    const fail = async (p, why) => { state.failed.push({ id: key(p), why }); await corral.out(`${key(p)}: ${why}; what needs it waits, the others go on.`, 'bad'); await keep(); };
    for (;;) {
      let moving = 0;
      for (const p of chosen) {
        if (isDone(p) || isFailed(p)) continue;
        const wait = before(p).filter((x) => !isDone(x));
        if (wait.length) { if (!wait.some(isFailed)) moving++; continue; }
        const fresh = await corral.forge.call(p.repo, `/pulls/${p.number}`).catch(() => null);
        if (fresh?.merged) { state.done.push(key(p)); await keep(); moving++; continue; }
        if (fresh?.state === 'closed') { await fail(p, 'closed without being merged'); continue; }
        if (fresh?.head?.sha) p.sha = fresh.head.sha;
        Object.assign(p, await checksOf(corral, p.repo, p.sha));
        if (p.state === 'running') { moving++; continue; }
        if (p.state === 'red') {
          // red because of what was just merged, perhaps: once per set of merges
          const merged = before(p).map(key).sort().join(',');
          if (merged && state.ran[key(p)] !== merged) {
            state.ran[key(p)] = merged; await keep();
            const n = await again(corral, p);
            if (n) { await corral.out(`${key(p)}: what it needs is merged, its checks run again`, 'info'); moving++; continue; }
          }
          await fail(p, `checks failed (${p.failed.slice(0, 3).join(', ')})`);
          continue;
        }
        try {
          const r = await corral.forge.call(p.repo, `/pulls/${p.number}/merge`, { method: 'PUT', body: { sha: p.sha, merge_method: 'merge' } });
          if (r && r.merged === false) throw new Error(r.message || 'refused');
          state.done.push(key(p)); moving++;
          await corral.out(`${key(p)}: merged`, 'ok'); await keep();
        } catch (e) { await fail(p, `not merged (${String(e.message || e).slice(0, 200)})`); }
      }
      const left = chosen.filter((p) => !isDone(p) && !isFailed(p) && !before(p).some(isFailed));
      if (!left.length || !moving) break;
      if (Date.now() - started > budget) {
        await corral.out(`${state.done.length} of ${chosen.length} merged, the checks of the others still run. Resume in a moment: it goes on from here.`, 'warn');
        await keep();
        return table(await openOf(corral, eco), eco, { repo, state });
      }
      // what was unblocked by a merge starts at once; checks that run are looked at now and then
      if (!left.some((p) => !before(p).some((x) => !isDone(x)) && p.state !== 'running')) await sleep(pause);
    }
    const stuck = chosen.filter((p) => !isDone(p) && !isFailed(p)).map(key);
    await corral.out(`Merged: ${state.done.length} of ${chosen.length}.${stuck.length ? ` Waiting on one that failed: ${stuck.join(', ')}.` : ''}`, state.failed.length ? 'warn' : 'ok');
    state.over = true;
    await corral.storage.set('merge', null);
    prs = await openOf(corral, eco);
    return table(prs, eco, { repo, state });
  },
};
