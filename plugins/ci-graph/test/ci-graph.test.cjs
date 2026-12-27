'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const plugin = require('../index.cjs');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');

const steps = [['access', 'verify'], ['install', 'verify'], ['test', 'verify'], ['build', 'verify'], ['sast', 'security'], ['pentest', 'security'], ['deliver', 'deliver'], ['docs', 'docs'], ['train', 'train']].map(([id, stage]) => ({ id, stage, label: id, blocking: true }));
const contract = () => ({ version: 3, stages: [
  { name: 'web', steps: { deliver: { use: 'ci/lib/x' }, test: { run: 't' }, install: { run: 'i' }, sast: { use: 'ci/lib/s' }, pentest: { use: 'ci/lib/own' }, docs: { run: 'd' } } },
  { name: 'mobile', steps: { install: { run: 'i' }, deliver: { skip: 'lanes' } }, lanes: { ios: { steps: { build: { run: 'b' }, deliver: { run: 'x' } } }, android: { steps: {} } } },
] });
const corralOf = (answer) => ({ ...fakeCorral(), ci: async (repo) => ({ repo, file: 'app/ci/ci.yml', steps, libs: [], problems: [], ...answer }), ciRender: async () => ({ text: '', problems: ['tracks.web.test.run: a non-empty text is required'] }) });
const after = (g, id) => g.edges.filter(([a]) => a === id).map(([, b]) => b).sort();

test('the graph follows the generated pipeline: checks, security, deliveries, documentation', async () => {
  const { view: g } = await plugin.graph({ repo: 'app' }, corralOf({ contract: contract() }));
  assert.deepEqual(after(g, 'trigger'), ['g/web/-/install']);
  assert.deepEqual(after(g, 'g/web/-/test'), ['g/mobile/android/install', 'g/mobile/ios/install'], 'the checks of the second track come next, not after the delivery of the first');
  assert.deepEqual(after(g, 'g/mobile/android/install'), ['security/sast']);
  assert.deepEqual(after(g, 'security/pentest'), ['g/web/-/deliver']);
  assert.deepEqual(after(g, 'g/web/-/deliver'), ['g/mobile/android/deliver', 'g/mobile/ios/deliver']);
  assert.deepEqual(after(g, 'g/mobile/ios/deliver'), ['docs/docs']);
  assert.deepEqual(after(g, 'docs/docs'), ['end']);
  const ids = new Set(g.nodes.map(n => n.id)), groups = new Set(g.groups.map(x => x.id));
  assert.equal(ids.size, g.nodes.length); assert.ok(g.edges.flat().every(x => ids.has(x)) && g.nodes.every(n => groups.has(n.group)));
});

test('a step that Corral does not know is drawn with what is wrong, the rest stays', async () => {
  const c = contract(); c.stages[0].steps.fuzz = { run: 'f' }; c.stages[1].lanes.ios.steps.build = 'half-written';
  const problems = ['tracks.web.unknown step “fuzz” (access, install)', 'tracks.mobile.parallel.ios.build: must be a mapping (run | script | use | skip)'];
  const { view: g } = await plugin.graph({ repo: 'app' }, corralOf({ contract: c, problems }));
  const node = id => g.nodes.find(n => n.id === id);
  assert.match(node('g/web/-/fuzz').sub, /unknown step/); assert.match(node('g/web/-/fuzz').detail.what, /“fuzz”/);
  assert.match(node('g/mobile/ios/build').sub, /to fix/);
  assert.equal(node('g/web/-/test').sub, 'run'); assert.deepEqual(g.problems, problems); assert.ok(g.model);
});

test('what cannot be drawn is said; the problems of an edited model come from the text it would write', async () => {
  let r = await plugin.graph({ repo: 'app' }, corralOf({ contract: null, problems: ['tracks.web.unknown step “pentest” (…)'] }));
  assert.deepEqual(r.view.nodes, []); assert.match(r.view.notes[0], /update Corral/);
  r = await plugin.graph({ repo: 'app' }, corralOf({ file: null, contract: null }));
  assert.match(r.view.notes[0], /No ci\/ci\.yml/);
  const model = plugin.modelOf(contract());
  r = await plugin.preview({ repo: 'app', model: JSON.stringify(model) }, corralOf({ contract: contract() }));
  assert.match(r.view.nodes.find(n => n.id === 'g/web/-/test').sub, /to fix/); assert.equal(r.view.dirty, true);
  r = await plugin.graph({ repo: 'app' }, corralOf({ contract: { version: 3, stages: [{ name: 'main', steps: { deliver: { skip: 'x' } } }] } }));
  assert.deepEqual(r.view.edges, [['trigger', 'g/main/-/deliver'], ['g/main/-/deliver', 'end']]);
});

test('the training of a model: after the checks, by hand, the release does not wait for it', async () => {
  const { view: g } = await plugin.graph({ repo: 'ml' }, corralOf({ contract: { version: 3, stages: [{ name: 'main', steps: { test: { run: 't' }, train: { use: 'ci/lib/model-train' }, deliver: { skip: 'x' } } }] } }));
  assert.deepEqual(g.edges, [['trigger', 'g/main/-/test'], ['g/main/-/test', 'g/main/-/deliver'], ['g/main/-/test', 'train/train'], ['g/main/-/deliver', 'end']]);
  assert.equal(g.nodes.find((n) => n.id === 'train/train').sub, 'model-train');
});
