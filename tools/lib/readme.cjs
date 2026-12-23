'use strict';
/**
 * README.md of the library, written from tools/readme.template.md and what plugins/ holds: the table of the plugins,
 * the detail of each one (from its manifest, in English), the slots, the permissions and the API of Corral.
 * Never edit README.md: edit the template or the manifests, then `npm run sync` (the CI checks it is up to date).
 */
const fs = require('node:fs');
const path = require('node:path');
const R = require('./rules.cjs');

const cell = (t) => String(t ?? '').replace(/\|/g, '/').replace(/\n/g, ' ');

function table(list) {
  const rows = list.filter((p) => !p.problems.length).map((p) => {
    const m = p.manifest;
    const where = [...new Set((m.contributes.actions || []).map((a) => R.SLOTS[a.slot]?.en || a.slot))].join('; ') || 'Plugins screen';
    return `| [\`${p.id}\`](#${p.id}) | ${cell(m.name)} | ${m.version} | ${(m.permissions || []).join(', ') || 'none'} | ${cell(where)} |`;
  });
  return ['| Plugin | Name | Version | Permissions | Where it appears |', '|---|---|---|---|---|', ...rows].join('\n');
}

function details(list) {
  return list.filter((p) => !p.problems.length).map((p) => {
    const m = p.manifest;
    const perms = (m.permissions || []).map((x) => `\`${x}\` (${R.PERMISSIONS[x].en})`).join(', ') || 'none: it only shows things';
    const actions = (m.contributes.actions || []).map((a) => `**${cell(a.title)}** in ${R.SLOTS[a.slot]?.en || a.slot}`);
    const cmds = m.contributes.commands.filter((c) => !c.hidden).map((c) => `- \`${c.id}\` **${cell(c.title)}**: ${cell(c.description || '')}`);
    return [
      `<a id="${p.id}"></a>`,
      `### ${cell(m.name)} (\`${p.id}\` ${m.version})`,
      '',
      m.description,
      '',
      `- **Permissions**: ${perms}.`,
      `- **Where**: ${actions.join('; ') || 'Plugins screen, Run button'}.`,
      `- **Files**: [plugins/${p.id}](plugins/${p.id})${fs.existsSync(path.join(p.dir, 'README.md')) ? ` · [README](plugins/${p.id}/README.md)` : ''}`,
      '',
      cmds.length ? '<details><summary>Commands</summary>\n\n' + cmds.join('\n') + '\n\n</details>' : '',
    ].filter((x, i, a) => !(x === '' && a[i - 1] === '')).join('\n');
  }).join('\n\n');
}

const slots = () => ['| Slot | Where | Arguments received |', '|---|---|---|', ...Object.entries(R.SLOTS).map(([k, v]) => `| \`${k}\` | ${v.en} | ${v.args || 'none'} |`)].join('\n');
const permissions = () => ['| Permission | What it allows |', '|---|---|', ...Object.entries(R.PERMISSIONS).map(([k, v]) => `| \`${k}\` | ${v.en} |`)].join('\n');
const api = () => ['| Call | Permission | Role |', '|---|---|---|', ...R.API.map(([call, perm, what]) => `| \`${call}\` | ${perm ? '`' + perm + '`' : 'none'} | ${what} |`)].join('\n');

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
