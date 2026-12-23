'use strict';
/**
 * Staging or production, in one click: the scripts of a repository (package.json), each runnable against the
 * development, staging or production values of the vault. A click opens a VS Code terminal with the variables of that
 * environment injected (`corral vault run`), so the same code talks to the chosen database. Production asks first.
 *
 * Which scripts: `corral.envScripts` in package.json if present (a list of script names), otherwise every script
 * except the checks (test, lint, format, typecheck, check…).
 */
const path = require('path');

const ENVS = [
  { id: 'dev', label: 'Dev', icon: 'play' },
  { id: 'staging', label: 'Staging', icon: 'play' },
  { id: 'prod', label: 'Production', icon: 'warn' },
];
const CHECKS = /^(test|lint|format|typecheck|check|verify|pre|post|prepare|eas-build)|:(check|watch|coverage)$/;

async function repoOf(corral, repo) {
  if (!repo) throw new Error('Choose a repository.');
  const r = (await corral.fleet()).find((x) => x.name === repo);
  if (!r) throw new Error(`${repo} is not in the fleet (repos.txt).`);
  // the starter folder and a folder opened by hand are on disk without being a clone of the fleet: their folder is enough
  if (!r.cloned && !(r.dir && (await corral.list(r.dir).then(() => true, () => false)))) throw new Error(`${repo}: not cloned (Repositories screen, Clone).`);
  return r;
}

/** The scripts worth running against an environment: [{ name, command }]. */
function scriptsOf(pkg) {
  const all = pkg.scripts || {};
  const wanted = Array.isArray(pkg.corral?.envScripts) ? pkg.corral.envScripts : Object.keys(all).filter((n) => !CHECKS.test(n));
  return wanted.filter((n) => all[n]).map((name) => ({ name, command: all[name] }));
}

module.exports = {
  scriptsOf,

  /** The table: one row per script, one button per environment that has values in the vault. */
  async open({ repo }, corral) {
    const r = await repoOf(corral, repo);
    const text = await corral.readFile(path.join(r.dir, 'package.json')).catch(() => null);
    const pkg = text ? JSON.parse(text) : {};
    const keys = await corral.vault.keys(repo).catch(() => ({}));
    const count = Object.fromEntries(ENVS.map((e) => [e.id, Object.values(keys).filter((k) => k.envs.includes(e.id)).length]));
    const ready = ENVS.filter((e) => count[e.id] > 0);
    return {
      view: {
        kind: 'table', title: 'Staging or production', icon: 'layers', repo,
        notes: ENVS.map((e) => `${e.label}: ${count[e.id]} key(s)`),
        problems: [...(text ? [] : [`${repo} has no package.json: no script to run.`]), ...(ready.length ? [] : [`No value in the vault for ${repo}: add them in the Vault screen first.`])],
        columns: [{ id: 'name', label: 'Script' }, { id: 'command', label: 'Command', mono: true }],
        rows: scriptsOf(pkg).map((s) => ({
          id: s.name,
          cells: { name: s.name, command: s.command },
          actions: ready.map((e) => ({
            label: e.label, text: true, icon: e.icon, command: 'run', args: { env: e.id },
            ...(e.id === 'prod' ? { confirm: `Run npm run ${s.name} against the PRODUCTION database of ${repo}?`, danger: true } : {}),
          })),
        })),
        empty: 'No script in package.json.',
        foot: 'A terminal opens with the variables of the environment chosen; nothing is written in the repository.',
      },
    };
  },

  /** Runs one script with the values of one environment, in a VS Code terminal. */
  async run({ repo, ids, script, env }, corral) {
    const name = script || String(ids || '').split(',')[0];
    if (!ENVS.some((e) => e.id === env)) throw new Error('Environment: dev, staging or prod.');
    if (!/^[\w:.-]+$/.test(name || '')) throw new Error('Choose a script.');
    await repoOf(corral, repo);
    await corral.run(`vault run --env ${env} --repo ${repo} -- npm run ${name}`);
    await corral.out(`${repo}: npm run ${name} on ${env}`, env === 'prod' ? 'warn' : 'ok');
  },
};
