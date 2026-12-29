'use strict';
/**
 * The rules Corral applies to a plugin, for the tools of this repository: the same checks as core/plugins.cjs of
 * Corral (identifier, version, permissions, slots, commands), the same SHA-256 of the files, the same catalog.json and
 * the same table between the markers of the README (so `corral plugin publish` and these tools agree).
 * When Corral adds a permission or a slot, add it here too (test/tools.test.cjs lists them).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PERMISSIONS = {
  process: { en: 'run programs and open terminals', fr: 'lancer des programmes et ouvrir des terminaux' },
  network: { en: 'reach the network', fr: 'accéder au réseau' },
  files: { en: 'read and write files of the workspace', fr: 'lire et écrire des fichiers de l’espace de travail' },
  corral: { en: 'run corral commands', fr: 'lancer des commandes corral' },
  connectors: { en: 'use the connectors of the fleet', fr: 'utiliser les connecteurs de la flotte' },
  vault: { en: 'read values of the vault (asked each time)', fr: 'lire des valeurs du coffre (demandé à chaque fois)' },
  forge: { en: 'use the forge of the fleet: names of the CI secrets and variables, publishing from the vault and deleting (asked each time), CI runs', fr: 'utiliser la forge de la flotte : noms des secrets et variables de la CI, publication depuis le coffre et suppression (demandé à chaque fois), exécutions de la CI' },
  secrets: { en: 'keep its own secrets in VS Code', fr: 'garder ses propres secrets dans VS Code' },
  accounts: { en: 'manage authenticated workspace work accounts and local Git identity (confirmed)', fr: 'gérer les comptes de travail et les identités Git locales (confirmation)' },
  organization: { en: 'read organization members and visible work; change memberships after confirmation', fr: 'lire les membres et travaux visibles ; modifier les adhésions après confirmation' },
  terminals: { en: 'read the terminals open in VS Code and type in them (from a phone: agreed on the computer first)', fr: 'lire les terminaux ouverts dans VS Code et y taper (depuis un téléphone : accord donné d’abord sur l’ordinateur)' },
};
const SLOTS = {
  'vault.publish': { en: 'Vault, next to Publish', fr: 'Coffre, à côté de Publier', args: 'repo, env' },
  fleet: { en: 'Repositories, toolbar menu', fr: 'Dépôts, menu de la barre d’outils', args: 'names (the selected repositories)' },
  'repo.tools': { en: 'Tools of a repository', fr: 'Outils d’un dépôt', args: 'repo' },
  'repo.ci': { en: 'Pipelines of a repository, contract tab', fr: 'Pipelines d’un dépôt, onglet contrat', args: 'repo' },
  'repo.runners': { en: 'Pipelines of a repository, Runners tab', fr: 'Pipelines d’un dépôt, onglet Runners', args: 'repo' },
  'branches.commit': { en: 'Branches, graph: menu of a commit', fr: 'Branches, graphe : menu d’un commit', args: 'repo, sha, ref' },
  'branches.ref': { en: 'Branches, graph: menu of a branch', fr: 'Branches, graphe : menu d’une branche', args: 'repo, ref' },
  'branches.drop': { en: 'Branches, graph: a branch dropped on another one', fr: 'Branches, graphe : une branche déposée sur une autre', args: 'repo, source, target' },
  docs: { en: 'Documents, toolbar', fr: 'Documents, barre d’outils', args: 'repo, version' },
  releases: { en: 'Versions, header', fr: 'Versions, en-tête', args: 'repo, tag' },
  security: { en: 'Security of a repository, Protection card', fr: 'Sécurité d’un dépôt, carte Protection', args: 'repo' },
  home: { en: 'Home, quick actions', fr: 'Accueil, actions rapides', args: '' },
};
/** What a plugin can call on `corral`, and the permission it needs (empty: always allowed). Mirrors core/plugin-runner.cjs. */
const API = [
  ['corral.out(text, tone)', '', 'a line in the output (tone: ok, info, warn, bad, dim)'],
  ['corral.fleet()', '', 'the repositories of repos.txt: [{ name, dir, cloned, enabled }]'],
  ['corral.env(key)', '', 'a setting of corral.env (never a secret)'],
  ['corral.os', '', '{ platform, arch, release }'],
  ['corral.language', '', 'fr or en: the language of Corral (4.2)'],
  ['corral.pick(items, options), corral.input(prompt), corral.confirm(message)', '', 'ask something in VS Code'],
  ['corral.storage.get(key), corral.storage.set(key, value)', '', 'the small state of the plugin (kept between runs)'],
  ['corral.exec(program, args, { cwd, input, timeout })', 'process', 'run a program (no shell); a secret value goes through input'],
  ['corral.terminal(name, lines, { window })', 'process', 'show commands in a VS Code terminal; window: true opens it in a floating window of its own (a log to watch)'],
  ['corral.fetchJson(url), corral.fetchRaw(url, init)', 'network', 'call an API'],
  ['corral.readFile(path), corral.list(dir), corral.writeFile(path, text)', 'files', 'read and write in the starter folder or a repository'],
  ['corral.page(file)', 'files', 'a Markdown file to show as a page: { text, images, modified } (4.2)'],
  ['corral.terminals.list(), text(id), screen(id), type(id, text), key(id, key), create({ name, cwd }), show(id), close(id)', 'terminals', 'the terminals open in VS Code (4.2)'],
  ['corral.ci(repo), corral.ciRender(repo, model), corral.ciWrite(repo, model)', 'files', 'read, preview and write ci/ci.yml of a repository'],
  ['corral.ecosystem(), corral.release(repo)', 'files', 'the map of the ecosystem (repos.deps.txt) and what a repository would release'],
  ['corral.run(line)', 'corral', 'run a corral command'],
  ['corral.connector(id, action, args)', 'connectors', 'a connector of the fleet (Slack, Matrix…)'],
  ['corral.vault.resolve(repo, env, purpose), corral.vault.plan(repo, env), corral.vault.keys(repo)', 'vault', 'the values of the vault, after the user agrees'],
  ['corral.vault.inventory(), corral.vault.declare(entries)', 'vault', 'names only (with what is still to fill), and keys to fill without a value (a value already there is never replaced)'],
  ['corral.vault.fill(entries)', 'vault', 'values typed in a form, or copied inside the vault (from), written only where the vault has none'],
  ['corral.vault.targets(repo, env), corral.vault.compare(entries)', 'vault', 'where Publish sends each key (names only), and values read elsewhere compared with the vault (same, different, absent; no value back)'],
  ['corral.vault.update(entries)', 'vault', 'replace values that changed on their provider, after a confirmation naming each key'],
  ['corral.secrets.get(key), corral.secrets.set(key, value)', 'secrets', 'the secrets of the plugin, kept by VS Code'],
  ['corral.accounts.list(repo), add(repo), select(repo,id), rotate(id), remove(id), check(repo,id), git(repo,id,operation)', 'accounts', 'host-mediated profiles, authentication and local Git; tokens never leave the host'],
  ['corral.organization.overview(repo,names,refresh), team(repo,id), change(repo,change)', 'organization', 'bounded membership and visible work inventory, confirmed membership changes'],
];
const ID = /^[a-z][a-z0-9-]{1,39}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/;
const CATALOG_DOC = 'Plugins of Corral: written by `corral plugin publish`. Each folder plugins/<id> is installed with `corral plugin install <this repository>/plugins/<id>`; integrity is the SHA-256 of its files, checked by Corral before it runs.';

/** The problems of a manifest (empty when it is valid): the checks of Corral. */
function validate(m, folderName) {
  const p = [];
  if (!m || typeof m !== 'object') return ['corral-plugin.json is missing or is not JSON'];
  if (!ID.test(m.id || '')) p.push('id: lowercase letters, digits and dashes (2 to 40)');
  if (folderName && m.id !== folderName) p.push('id must be the name of its folder (' + folderName + ')');
  if (typeof m.name !== 'string' || !m.name.trim()) p.push('name is required');
  if (!VERSION.test(m.version || '')) p.push('version: SemVer (1.0.0)');
  if (typeof m.main !== 'string' || !/^[\w./-]+\.c?js$/.test(m.main) || m.main.includes('..')) p.push('main: a .cjs or .js file of the plugin');
  for (const x of m.permissions || []) if (!PERMISSIONS[x]) p.push('unknown permission: ' + x + ' (' + Object.keys(PERMISSIONS).join(', ') + ')');
  const cmds = m.contributes?.commands;
  if (!Array.isArray(cmds) || !cmds.length) p.push('contributes.commands: at least one command');
  else for (const c of cmds) if (!/^[a-z][a-z0-9-]{0,39}$/.test(c?.id || '') || typeof c.title !== 'string') p.push('each command needs an id and a title');
  for (const a of m.contributes?.actions || []) {
    if (!SLOTS[a?.slot]) p.push('unknown slot: ' + a?.slot + ' (' + Object.keys(SLOTS).join(', ') + ')');
    if (!(cmds || []).some((c) => c.id === a?.command)) p.push('action ' + (a?.id || '?') + ': command ' + a?.command + ' is not declared');
  }
  return p;
}

// a text file counts with LF line ends: a checkout that turns them into CRLF (git on Windows) keeps the same SHA-256
const TEXT = /\.(c?js|mjs|json|md|txt|ya?ml|css|html?|ts|svg|csv)$/i;
const lf = (name, buf) => (TEXT.test(name) && buf.includes(13) ? Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8') : buf);

/** SHA-256 of the files of a plugin (names and contents, sorted, text files with LF line ends; .git, node_modules and .DS_Store left out), as Corral computes it. */
function integrity(dir) {
  const hash = crypto.createHash('sha256');
  const walk = (rel) => {
    const entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules' || e.name === '.DS_Store') continue;
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) { hash.update(r + '\0'); hash.update(lf(r, fs.readFileSync(path.join(dir, r)))); hash.update('\0'); }
    }
  };
  walk('');
  return 'sha256-' + hash.digest('base64');
}

/** The plugins of a library folder (plugins/<id>): { id, dir, manifest, problems, integrity }. */
function discover(root) {
  const base = path.join(root, 'plugins');
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort().map((id) => {
    const dir = path.join(base, id);
    let manifest = null;
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'corral-plugin.json'), 'utf8')); } catch { /* reported below */ }
    const problems = validate(manifest, id);
    return { id, dir, manifest, problems, integrity: integrity(dir) };
  });
}

/**
 * catalog.json, as `corral plugin publish` writes it: each plugin with its version, its SHA-256 and the history of its
 * versions. `updated` moves only when something changed, so writing it twice gives the same file.
 */
function catalogOf(list, previous, { corralVersion = previous?.corral || '3.0.0', now = new Date().toISOString() } = {}) {
  const before = Object.fromEntries((previous?.plugins || []).map((x) => [x.id, x]));
  let changed = !previous;
  const plugins = list.filter((p) => !p.problems.length).map((p) => {
    const was = before[p.id];
    const versions = [...(was?.versions || [])];
    if (!versions.length || versions[versions.length - 1].version !== p.manifest.version || versions[versions.length - 1].integrity !== p.integrity) {
      if (versions.length && versions[versions.length - 1].version === p.manifest.version) versions.pop();
      versions.push({ version: p.manifest.version, integrity: p.integrity, date: now.slice(0, 10) });
      changed = true;
    }
    const m = p.manifest;
    const entry = { id: p.id, name: m.name, version: m.version, description: m.description || '', author: m.author || '', engines: m.engines || {}, permissions: m.permissions || [], slots: [...new Set((m.contributes?.actions || []).map((a) => a.slot))], path: 'plugins/' + p.id, integrity: p.integrity, builtin: true, versions: versions.slice(-30) };
    if (!was || JSON.stringify({ ...was, versions: 0 }) !== JSON.stringify({ ...entry, versions: 0 })) changed = true;
    return entry;
  });
  if ((previous?.plugins || []).some((x) => !list.some((p) => p.id === x.id))) changed = true; // removed folders leave the catalog
  return { $doc: CATALOG_DOC, corral: corralVersion, updated: changed ? now : previous.updated, plugins: plugins.sort((a, b) => a.id.localeCompare(b.id)) };
}

/** The table between the markers of the README, exactly as `corral plugin publish` writes it. */
function readmeBlock(catalog) {
  const rows = catalog.plugins.map((p) => '| `' + p.id + '` | ' + p.name + ' | ' + p.version + ' | ' + (p.permissions.join(', ') || 'none') + ' | ' + String(p.description).replace(/\|/g, '/').replace(/\n/g, ' ') + ' |');
  return ['<!-- corral:plugins -->', '| Plugin | Name | Version | Permissions | What it does |', '|---|---|---|---|---|', ...rows, '<!-- /corral:plugins -->'].join('\n');
}

module.exports = { PERMISSIONS, SLOTS, API, ID, VERSION, validate, integrity, discover, catalogOf, readmeBlock };
