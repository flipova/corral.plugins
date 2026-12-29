'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

const folders = { '': ['app', 'starter', 'empty', 'NOTES.md', '.git'], '/w/app': ['src', 'SETUP.md', 'readme.fr.md', 'README.md', 'a.txt', '.hidden.md'], starter: ['README.md'], empty: ['x.js'] };
const make = () => {
  const corral = fakeCorral({ fleet: [{ name: 'app', dir: '/w/app', cloned: true }, { name: 'gone', dir: '/w/gone', cloned: false }] });
  corral.list = async (dir) => { if (!folders[dir]) throw new Error('ENOENT'); return folders[dir]; };
  corral.page = async (file) => { corral.calls.push({ page: file }); return { text: '# ' + file, images: {}, modified: '2026-12-29' }; };
  return corral;
};

test('project-pages: README first, then by name; hidden files are left out', () => {
  assert.deepEqual(plugin.documentsOf(folders['/w/app']), ['README.md', 'readme.fr.md', 'SETUP.md']);
});

test('project-pages: a tab per document, one read at a time, every project with a document in the list', async () => {
  const corral = make();
  const { view } = await plugin.open({ repo: 'app' }, corral);
  assert.deepEqual([view.kind, view.open, view.tabs.map((x) => x.label)], ['pages', 'README.md', ['README', 'readme.fr', 'SETUP']]);
  assert.deepEqual(view.choice.options.map((o) => o.value), ['.', 'app', 'starter']);
  assert.equal(view.page.folder, '/w/app');
  const next = await plugin.open({ ...view.choose.args, open: 'SETUP.md' }, corral);
  assert.equal(next.view.open, 'SETUP.md');
  assert.deepEqual(corral.calls, [{ page: '/w/app/README.md' }, { page: '/w/app/SETUP.md' }]);
});

test('project-pages: the workspace itself, a project without a document, a file that cannot be read', async () => {
  const corral = make();
  assert.equal((await plugin.open({}, corral)).view.page.text, '# NOTES.md');
  const none = (await plugin.open({ repo: 'gone' }, corral)).view;
  assert.deepEqual([none.tabs, none.page], [[], undefined]);
  corral.page = async () => { throw new Error('too large'); };
  assert.match((await plugin.open({ repo: 'app' }, corral)).view.page.text, /could not be read: too large/);
});
