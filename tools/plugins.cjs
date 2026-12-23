#!/usr/bin/env node
'use strict';
/**
 * The tools of the library of plugins (no dependency, Node 20 or later):
 *
 *   node tools/plugins.cjs new [id] [--name text] [--description text] [--permissions a,b] [--slot s] [--view rows|table|graph]
 *       writes plugins/<id>/ (manifest, code, README, test) from a template; asks what is missing when run in a terminal
 *   node tools/plugins.cjs check [--base <git ref>]
 *       every plugin as Corral will check it, its code loads and exports its commands, its tests pass, the version moved
 *       when the files changed (against the catalog of --base, origin/<base branch> in a pull request), and catalog.json and
 *       README.md are up to date
 *   node tools/plugins.cjs sync [--check]
 *       writes catalog.json and README.md from the plugins present (--check: only says whether they are up to date)
 *   node tools/plugins.cjs contribute <id> [--message text]
 *       a branch plugin/<id>, the checks, catalog and README, a commit, a push and a pull request: merged after a review
 *   node tools/plugins.cjs list
 *
 * npm run new | check | sync | contribute -- <id> do the same.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const R = require('./lib/rules.cjs');
const readme = require('./lib/readme.cjs');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name, dflt = '') => { const i = argv.indexOf('--' + name); return i > 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt; };
const has = (name) => argv.includes('--' + name);
const positional = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !(i > 0 && all[i - 1].startsWith('--') && !['--check'].includes(all[i - 1])));
const say = (text) => process.stdout.write(text + '\n');
const fail = (text) => { process.stderr.write('✖ ' + text + '\n'); process.exitCode = 1; };
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const readJson = (f, dflt = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };

// ---- generated files ------------------------------------------------------------------------------------------------
function generated() {
  const list = R.discover(ROOT);
  const previous = readJson(path.join(ROOT, 'catalog.json'));
  const catalog = R.catalogOf(list, previous);
  return { list, catalog, files: { 'catalog.json': JSON.stringify(catalog, null, 2) + '\n', 'README.md': readme.render(ROOT, list, catalog) } };
}
function sync(check) {
  const { files } = generated();
  const stale = Object.entries(files).filter(([f, text]) => { const cur = fs.existsSync(path.join(ROOT, f)) ? fs.readFileSync(path.join(ROOT, f), 'utf8') : ''; return cur !== text; }).map(([f]) => f);
  if (check) {
    if (stale.length) fail(`out of date: ${stale.join(', ')} (run: npm run sync)`);
    else say('catalog.json and README.md are up to date');
    return stale;
  }
  for (const f of stale) fs.writeFileSync(path.join(ROOT, f), files[f]);
  say(stale.length ? `written: ${stale.join(', ')}` : 'catalog.json and README.md were up to date');
  return stale;
}

// ---- check ----------------------------------------------------------------------------------------------------------
function baseCatalog() {
  let ref = flag('base');
  if (!ref && process.env.GITHUB_BASE_REF) {
    ref = 'origin/' + process.env.GITHUB_BASE_REF;
    try { git('rev-parse', '--verify', '-q', ref); } catch { try { git('fetch', '-q', '--depth=1', 'origin', process.env.GITHUB_BASE_REF); ref = 'FETCH_HEAD'; } catch { return null; } }
  }
  if (!ref) return null;
  try { return { ref, catalog: JSON.parse(git('show', ref + ':catalog.json')) }; } catch { return null; }
}
function check() {
  const list = R.discover(ROOT);
  const base = baseCatalog();
  let problems = 0;
  for (const p of list) {
    const errs = [...p.problems];
    const warns = [];
    const m = p.manifest || {};
    if (!errs.length) {
      const main = path.join(p.dir, m.main);
      if (!fs.existsSync(main)) errs.push(`main ${m.main} is missing`);
      else {
        const syntax = spawnSync(process.execPath, ['--check', main], { encoding: 'utf8' });
        if (syntax.status !== 0) errs.push('syntax: ' + (syntax.stderr || '').trim().split('\n').slice(0, 3).join(' '));
        else {
          try {
            const mod = require(main);
            if (typeof mod.activate !== 'function') for (const c of m.contributes.commands) if (typeof mod[c.id] !== 'function') errs.push(`command ${c.id} is declared but ${m.main} does not export it`);
          } catch (e) { errs.push('loading: ' + e.message); }
        }
      }
      if (!fs.existsSync(path.join(p.dir, 'README.md'))) errs.push('README.md of the plugin is missing (what it does, what it needs)');
      if (!m.description || m.description.length < 30) errs.push('description: say in a sentence or two what it does (shown in Corral and in the README)');
      if (!m.l10n?.fr) warns.push('no l10n.fr: the French interface shows the English texts');
      if (!(m.permissions || []).length) warns.push('no permission: it can only show things (out, fleet, storage)');
      const was = base?.catalog.plugins.find((x) => x.id === p.id);
      if (was && was.version === m.version && was.integrity !== p.integrity) errs.push(`its files changed but its version is still ${m.version} (as in ${base.ref}): raise the version in corral-plugin.json`);
      if (was && compareVersions(m.version, was.version) < 0) errs.push(`version ${m.version} is lower than ${was.version} in ${base.ref}`);
    }
    problems += errs.length;
    say(`${errs.length ? '✖' : '✓'} ${p.id}${m.version ? ' ' + m.version : ''}${warns.length ? '  (' + warns.join('; ') + ')' : ''}`);
    for (const e of errs) say('    ' + e);
  }
  // tests: the tools, then each plugin that has some
  const tests = [path.join(ROOT, 'test'), ...list.map((p) => path.join(p.dir, 'test'))].filter((d) => fs.existsSync(d)).flatMap((d) => fs.readdirSync(d).filter((f) => /\.test\.c?js$/.test(f)).map((f) => path.join(d, f)));
  if (tests.length) {
    const r = spawnSync(process.execPath, ['--test', ...tests], { encoding: 'utf8', cwd: ROOT });
    const summary = (r.stdout || '').split('\n').filter((l) => /^# (pass|fail)/.test(l)).join(', ');
    say(`tests: ${summary || 'no output'}`);
    if (r.status !== 0) { problems++; say((r.stdout || '').split('\n').filter((l) => /^not ok|error:|expected|actual/.test(l.trim())).slice(0, 20).map((l) => '    ' + l).join('\n')); }
  }
  if (!has('no-generated')) problems += sync(true).length;
  // every Markdown file starts with a translate badge (tools/translate-badges.cjs, copied from Corral)
  try {
    const missing = require('./translate-badges.cjs').run({ dir: ROOT, check: true, web: 'https://github.com/flipova/corral.plugins', exclude: ['tools/readme.template.md'] });
    if (missing.length) { problems++; say(`✖ translate badge missing: ${missing.join(', ')} (node tools/translate-badges.cjs)`); }
  } catch (e) { say('translate badges not checked: ' + e.message); }
  if (problems) fail(`${problems} problem(s)`);
  else say(`${list.length} plugins: ready`);
}
function compareVersions(a, b) { const x = a.split(/[.-]/).map(Number), y = b.split(/[.-]/).map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; }

// ---- new ------------------------------------------------------------------------------------------------------------
async function ask(question, dflt = '') {
  if (!process.stdin.isTTY) return dflt;
  const rl = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${question}${dflt ? ` (${dflt})` : ''} : `)).trim();
  rl.close();
  return a || dflt;
}
async function create() {
  const id = positional[0] || await ask('Identifiant du plugin (minuscules, chiffres, tirets)');
  if (!R.ID.test(id || '')) return fail('id: lowercase letters, digits and dashes (2 to 40), e.g. my-plugin');
  const dir = path.join(ROOT, 'plugins', id);
  if (fs.existsSync(dir)) return fail(`plugins/${id} exists already`);
  const name = flag('name') || await ask('Nom affiché', id.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()));
  const description = flag('description') || await ask('Ce qu’il fait, en une ou deux phrases', `Shows something useful about the repositories of the fleet.`);
  const permissions = (flag('permissions') || await ask(`Permissions (${Object.keys(R.PERMISSIONS).join(', ')} ; vide : aucune)`, '')).split(',').map((x) => x.trim()).filter(Boolean);
  const slot = flag('slot') || await ask(`Où ajouter un bouton (${Object.keys(R.SLOTS).join(', ')} ; vide : nulle part)`, 'repo.tools');
  const view = flag('view') || await ask('Résultat : rows (liste), table (tableau en plein écran) ou graph', 'table');
  let author = flag('author');
  if (!author) { try { author = git('config', 'user.name'); } catch { author = ''; } }
  const files = require('./lib/templates.cjs').plugin({ id, name, description, permissions, slot, view, author });
  const manifest = JSON.parse(files['corral-plugin.json']);
  const problems = R.validate(manifest, id);
  if (problems.length) return fail(problems.join('; '));
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
  say(`plugins/${id}/ written: ${Object.keys(files).join(', ')}`);
  say('Next: write the commands in index.cjs, try it in Corral (open this folder in the workspace, Plugins screen, Enable),');
  say(`then: npm run check, and npm run contribute -- ${id} to propose it.`);
}

// ---- contribute -----------------------------------------------------------------------------------------------------
function contribute() {
  const id = positional[0];
  if (!id || !fs.existsSync(path.join(ROOT, 'plugins', id))) return fail('give the id of a plugin of plugins/: npm run contribute -- <id>');
  const p = R.discover(ROOT).find((x) => x.id === id);
  if (p.problems.length) return fail(p.problems.join('; '));
  sync(false);
  process.exitCode = 0;
  check();
  if (process.exitCode) return fail('fix the problems above, then contribute again');
  const current = git('rev-parse', '--abbrev-ref', 'HEAD');
  const branch = current.startsWith('plugin/') ? current : `plugin/${id}`;
  if (branch !== current) git('switch', '-c', branch);
  git('add', '--', `plugins/${id}`, 'catalog.json', 'README.md');
  const isNew = !readJson(path.join(ROOT, 'catalog.json'), { plugins: [] }).plugins.some((x) => x.id === id && x.versions.length > 1);
  const message = flag('message') || `${isNew ? 'feat' : 'fix'}(${id}): ${p.manifest.name} ${p.manifest.version}`;
  try { git('commit', '-q', '-m', message); } catch { say('nothing new to commit'); }
  try { git('push', '-q', '-u', 'origin', branch); } catch (e) { return fail('push refused: ' + e.message.split('\n')[0] + ' (fork the repository and push to your fork, then open the pull request)'); }
  const body = [`Plugin \`${id}\` ${p.manifest.version}: ${p.manifest.description}`, '', `Permissions: ${(p.manifest.permissions || []).join(', ') || 'none'}`, `Slots: ${[...new Set((p.manifest.contributes.actions || []).map((a) => a.slot))].join(', ') || 'none'}`, '', 'Checked with `npm run check`. See the checklist of the template.'].join('\n');
  const pr = spawnSync('gh', ['pr', 'create', '--head', branch, '--title', message, '--body', body], { cwd: ROOT, encoding: 'utf8' });
  if (pr.status === 0) say('pull request: ' + pr.stdout.trim() + ' (it is merged after a review)');
  else say(`branch ${branch} pushed: open the pull request on the forge (gh not available: ${(pr.stderr || pr.error?.message || '').trim().split('\n')[0]})`);
}

(async () => {
  if (cmd === 'new') await create();
  else if (cmd === 'check') check();
  else if (cmd === 'sync') sync(has('check'));
  else if (cmd === 'contribute') contribute();
  else if (cmd === 'list') for (const p of R.discover(ROOT)) say(`${p.id.padEnd(16)} ${(p.manifest?.version || '?').padEnd(8)} ${(p.manifest?.permissions || []).join(', ') || 'none'}${p.problems.length ? '  ✖ ' + p.problems.join('; ') : ''}`);
  else { say(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 20).map((l) => l.replace(/^ \*\/?\s?/, '')).join('\n')); if (cmd) process.exitCode = 1; }
})();
