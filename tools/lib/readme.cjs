'use strict';
/**
 * README.md of the library, written from tools/readme.template.md and what plugins/ holds: the table of the plugins,
 * the detail of each one (in French when its manifest has l10n.fr), the slots, the permissions and the API of Corral.
 * Never edit README.md: edit the template or the manifests, then `npm run sync` (the CI checks it is up to date).
 */
const fs = require('node:fs');
const path = require('node:path');
const R = require('./rules.cjs');

const cell = (t) => String(t ?? '').replace(/\|/g, '/').replace(/\n/g, ' ');
const fr = (p) => p.manifest.l10n?.fr || {};

function table(list) {
  const rows = list.filter((p) => !p.problems.length).map((p) => {
    const m = p.manifest;
    const where = [...new Set((m.contributes.actions || []).map((a) => R.SLOTS[a.slot]?.fr || a.slot))].join(' ; ') || 'écran Plugins';
    return `| [\`${p.id}\`](#${p.id}) | ${cell(fr(p).name || m.name)} | ${m.version} | ${(m.permissions || []).join(', ') || 'aucune'} | ${cell(where)} |`;
  });
  return ['| Plugin | Nom | Version | Permissions | Où il apparaît |', '|---|---|---|---|---|', ...rows].join('\n');
}

function details(list) {
  return list.filter((p) => !p.problems.length).map((p) => {
    const m = p.manifest;
    const l = fr(p);
    const perms = (m.permissions || []).map((x) => `\`${x}\` (${R.PERMISSIONS[x].fr})`).join(', ') || 'aucune : il ne fait qu’afficher';
    const actions = (m.contributes.actions || []).map((a) => `**${cell(l.actions?.[a.id] || a.title)}** dans ${R.SLOTS[a.slot]?.fr || a.slot}`);
    const cmds = m.contributes.commands.filter((c) => !c.hidden).map((c) => { const lc = l.commands?.[c.id] || {}; return `- \`${c.id}\` **${cell(lc.title || c.title)}** : ${cell(lc.description || c.description || '')}`; });
    return [
      `<a id="${p.id}"></a>`,
      `### ${cell(l.name || m.name)} (\`${p.id}\` ${m.version})`,
      '',
      l.description || m.description,
      '',
      `- **Permissions** : ${perms}.`,
      `- **Où** : ${actions.join(' ; ') || 'écran Plugins, bouton Lancer'}.`,
      `- **Fichiers** : [plugins/${p.id}](plugins/${p.id})${fs.existsSync(path.join(p.dir, 'README.md')) ? ` · [README](plugins/${p.id}/README.md)` : ''}`,
      '',
      cmds.length ? '<details><summary>Commandes</summary>\n\n' + cmds.join('\n') + '\n\n</details>' : '',
    ].filter((x, i, a) => !(x === '' && a[i - 1] === '')).join('\n');
  }).join('\n\n');
}

const slots = () => ['| Emplacement | Où | Arguments reçus |', '|---|---|---|', ...Object.entries(R.SLOTS).map(([k, v]) => `| \`${k}\` | ${v.fr} | ${v.args || 'aucun'} |`)].join('\n');
const permissions = () => ['| Permission | Ce qu’elle autorise |', '|---|---|', ...Object.entries(R.PERMISSIONS).map(([k, v]) => `| \`${k}\` | ${v.fr} |`)].join('\n');
const api = () => ['| Appel | Permission | Rôle |', '|---|---|---|', ...R.API.map(([call, perm, what]) => `| \`${call}\` | ${perm ? '`' + perm + '`' : 'aucune'} | ${what} |`)].join('\n');

function render(root, list, catalog) {
  const template = fs.readFileSync(path.join(root, 'tools', 'readme.template.md'), 'utf8');
  const ok = list.filter((p) => !p.problems.length);
  const values = {
    count: String(ok.length),
    table: table(list),
    plugins: details(list),
    slots: slots(),
    permissions: permissions(),
    api: api(),
    'corral-block': R.readmeBlock(catalog),
  };
  return template.replace(/\{\{([a-z-]+)\}\}/g, (all, k) => (k in values ? values[k] : all));
}
module.exports = { render };
