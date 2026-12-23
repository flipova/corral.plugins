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
  secrets: { en: 'keep its own secrets in VS Code', fr: 'garder ses propres secrets dans VS Code' },
};
const SLOTS = {
  'vault.publish': { fr: 'Coffre, à côté de Publier', args: 'repo, env' },
  fleet: { fr: 'Dépôts, menu de la barre d’outils', args: 'names (les dépôts sélectionnés)' },
  'repo.tools': { fr: 'Outils d’un dépôt', args: 'repo' },
  'repo.ci': { fr: 'Pipelines d’un dépôt, onglet contrat', args: 'repo' },
  'branches.commit': { fr: 'Branches, graphe : menu d’un commit', args: 'repo, sha, ref' },
  'branches.ref': { fr: 'Branches, graphe : menu d’une branche', args: 'repo, ref' },
  'branches.drop': { fr: 'Branches, graphe : une branche déposée sur une autre', args: 'repo, source, target' },
  docs: { fr: 'Documents, barre d’outils', args: 'repo, version' },
  releases: { fr: 'Versions, en-tête', args: 'repo, tag' },
  security: { fr: 'Sécurité d’un dépôt, carte Protection', args: 'repo' },
  home: { fr: 'Accueil, actions rapides', args: '' },
};
/** What a plugin can call on `corral`, and the permission it needs (empty: always allowed). Mirrors core/plugin-runner.cjs. */
const API = [
  ['corral.out(text, tone)', '', 'une ligne dans la sortie (tone : ok, info, warn, bad, dim)'],
  ['corral.fleet()', '', 'les dépôts de repos.txt : [{ name, dir, cloned, enabled }]'],
  ['corral.env(key)', '', 'un réglage de corral.env (jamais un secret)'],
  ['corral.os', '', '{ platform, arch, release }'],
  ['corral.pick(items, options), corral.input(prompt), corral.confirm(message)', '', 'demander quelque chose dans VS Code'],
  ['corral.storage.get(key), corral.storage.set(key, value)', '', 'le petit état du plugin (gardé entre deux lancements)'],
  ['corral.exec(program, args, { cwd, input, timeout })', 'process', 'lancer un programme (sans shell) ; une valeur secrète passe par input'],
  ['corral.terminal(name, lines)', 'process', 'montrer des commandes dans un terminal VS Code'],
  ['corral.fetchJson(url), corral.fetchRaw(url, init)', 'network', 'appeler une API'],
  ['corral.readFile(path), corral.list(dir), corral.writeFile(path, text)', 'files', 'lire et écrire dans le dossier de départ ou un dépôt'],
  ['corral.ci(repo), corral.ciRender(repo, model), corral.ciWrite(repo, model)', 'files', 'lire, prévisualiser et écrire ci/ci.yml d’un dépôt'],
  ['corral.ecosystem(), corral.release(repo)', 'files', 'la carte de l’écosystème (repos.deps.txt) et ce qu’un dépôt publierait'],
  ['corral.run(line)', 'corral', 'lancer une commande corral'],
  ['corral.connector(id, action, args)', 'connectors', 'un connecteur de la flotte (Slack, Matrix…)'],
  ['corral.vault.resolve(repo, env, purpose), corral.vault.plan(repo, env), corral.vault.keys(repo)', 'vault', 'les valeurs du coffre, après accord de l’utilisateur'],
  ['corral.secrets.get(key), corral.secrets.set(key, value)', 'secrets', 'les secrets du plugin, gardés par VS Code'],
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

/** SHA-256 of the files of a plugin (names and contents, sorted; .git, node_modules and .DS_Store left out), as Corral computes it. */
function integrity(dir) {
  const hash = crypto.createHash('sha256');
  const walk = (rel) => {
    const entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules' || e.name === '.DS_Store') continue;
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) { hash.update(r + '\0'); hash.update(fs.readFileSync(path.join(dir, r))); hash.update('\0'); }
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
