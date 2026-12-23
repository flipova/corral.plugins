'use strict';
/** The files of a new plugin, from what `npm run new` asked: a working command to start from, its README and its test. */
const VIEWS = {
  rows: {
    returns: 'a list (rows), shown under the plugin in the Plugins screen',
    code: (c) => `  /** ${c.title}: one row per repository of the fleet. */
  async ${c.id}(args, corral) {
    const repos = await corral.fleet();
    await corral.out(repos.length + ' repositories in the fleet', 'ok');
    return { rows: repos.map((r) => ({ name: r.name, detail: r.cloned ? r.dir : 'not cloned', status: r.enabled ? 'enabled' : 'disabled', state: r.cloned ? 'ok' : 'warn' })) };
  },`,
    test: `  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[1].state, 'warn');`,
  },
  table: {
    returns: 'a table in full screen (view kind table): search, selection, actions',
    code: (c) => `  /** ${c.title}: a table of the repositories, with an action on each row and on the selection. */
  async ${c.id}(args, corral) {
    const repos = await corral.fleet();
    return {
      view: {
        kind: 'table', title: '${c.name}', repo: args.repo || '', select: true,
        notes: [repos.length + ' repositories'],
        columns: [{ id: 'name', label: 'Repository' }, { id: 'state', label: 'State', state: true }, { id: 'dir', label: 'Folder', mono: true }],
        rows: repos.map((r) => ({
          id: r.name, tone: r.cloned ? 'ok' : 'warn',
          cells: { name: r.name, state: r.cloned ? 'cloned' : 'not cloned', dir: r.dir || '' },
          actions: [{ label: 'Say hello', icon: 'play', command: 'hello' }],
        })),
        // an action of the header with selection: true receives the ids of the selected rows (ids, comma-separated)
        actions: [
          { label: 'Say hello', icon: 'play', command: 'hello', selection: true, confirm: 'Say hello to the {n} selected repositories?' },
          { label: 'Refresh', icon: 'refresh', command: '${c.id}' },
        ],
      },
    };
  },

  /** An action of the table: its answer (here the same table) replaces the view. */
  async hello(args, corral) {
    for (const name of String(args.ids || '').split(',').filter(Boolean)) await corral.out('Hello ' + name, 'ok');
    return module.exports.${c.id}(args, corral);
  },`,
    test: `  assert.equal(result.view.kind, 'table');
  assert.deepEqual(result.view.rows.map((r) => r.id), ['app', 'site']);
  const after = await plugin.hello({ ids: 'app' }, corral);
  assert.equal(after.view.kind, 'table');
  assert.match(corral.lines.map((l) => l.text).join('\\n'), /Hello app/);`,
  },
  graph: {
    returns: 'a graph in full screen (view kind graph): nodes, wires, groups, actions',
    code: (c) => `  /** ${c.title}: the repositories as nodes, in two groups. */
  async ${c.id}(args, corral) {
    const repos = await corral.fleet();
    return {
      view: {
        kind: 'graph', title: '${c.name}', repo: args.repo || '',
        groups: [{ id: 'cloned', label: 'Cloned' }, { id: 'missing', label: 'Not cloned' }],
        nodes: repos.map((r) => ({ id: r.name, label: r.name, sub: r.cloned ? 'cloned' : 'not cloned', group: r.cloned ? 'cloned' : 'missing', kind: r.cloned ? 'step' : 'skip', detail: { what: r.dir || '', how: 'enabled: ' + r.enabled } })),
        edges: repos.slice(1).map((r, i) => [repos[i].name, r.name]),
        actions: [{ label: 'Refresh', icon: 'refresh', command: '${c.id}' }],
      },
    };
  },`,
    test: `  assert.equal(result.view.kind, 'graph');
  assert.equal(result.view.nodes.length, 2);
  assert.deepEqual(result.view.edges, [['app', 'site']]);`,
  },
};

function plugin({ id, name, description, permissions = [], slot = '', view = 'table', author = '' }) {
  const v = VIEWS[view] || VIEWS.table;
  const c = { id: 'show', title: name, name };
  const manifest = {
    id, name, version: '0.1.0', description, author, main: 'index.cjs',
    engines: { corral: '>=3.0.0' }, permissions,
    contributes: {
      commands: [
        { id: c.id, title: name, description, args: slot && slot !== 'home' ? [] : [{ id: 'repo', label: 'Repository (optional)', type: 'text' }] },
        ...(view === 'table' ? [{ id: 'hello', title: 'Say hello', description: 'An action of the table.', hidden: true, args: [] }] : []),
      ],
      actions: slot ? [{ id: id.slice(0, 30) + '-' + slot.replace(/\./g, '-'), slot, command: c.id, title: name }] : [],
    },
    l10n: { fr: { name, description, commands: { [c.id]: { title: name, description } }, actions: slot ? { [id.slice(0, 30) + '-' + slot.replace(/\./g, '-')]: name } : {} } },
  };
  const index = `'use strict';
/**
 * ${name}: ${description}
 *
 * Each command receives its arguments (strings; a button of a screen gives its context: repo, names...) and \`corral\`,
 * the API of Corral (README of this repository, "API des plugins"). It returns ${v.returns}, or nothing.
 */
module.exports = {
${v.code(c)}
};
`;
  const readme = `# ${id}

${description}

- **Where**: ${slot ? 'a button in ' + slot : 'the Plugins screen of Corral (Run)'}.
- **Permissions**: ${permissions.join(', ') || 'none'}.
- **Needs**: nothing more.

Try it: open this repository in the workspace of Corral, then Plugins > ${name} > Enable, and run it.
`;
  const test = `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

test('${id}: ${c.id}', async () => {
  const corral = fakeCorral({ fleet: [{ name: 'app', dir: '/w/app', cloned: true, enabled: true }, { name: 'site', dir: '', cloned: false, enabled: true }] });
  const result = await plugin.${c.id}({}, corral);
${v.test}
});
`;
  return { 'corral-plugin.json': JSON.stringify(manifest, null, 2) + '\n', 'index.cjs': index, 'README.md': readme, [`test/${id}.test.cjs`]: test };
}
module.exports = { plugin, VIEWS };
