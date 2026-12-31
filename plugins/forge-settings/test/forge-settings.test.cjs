'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

const repo = { visibility: 'public', default_branch: 'main', delete_branch_on_merge: false, allow_auto_merge: true, allow_squash_merge: true, squash_merge_commit_title: 'PR_TITLE', has_wiki: true, description: 'Demo', topics: ['demo'], security_and_analysis: { dependabot_security_updates: { status: 'enabled' }, secret_scanning: { status: 'enabled' }, secret_scanning_push_protection: { status: 'disabled' } } };
const answers = (writes) => ({
  'git remote get-url origin': { stdout: 'https://github.com/example/demo.git\n' },
  '/^gh api -X (PATCH|PUT|POST)/': (line) => { writes.push(line); return { code: 0, stdout: '{}' }; },
  'gh api -X GET repos/example/demo/vulnerability-alerts': { code: 0, stdout: '' },
  'gh api -X GET repos/example/demo/private-vulnerability-reporting': { stdout: '{"enabled":true}' },
  'gh api -X GET repos/example/demo/actions/permissions/workflow': { stdout: '{"default_workflow_permissions":"write","can_approve_pull_request_reviews":false}' },
  'gh api -X GET repos/example/demo/rulesets?': { stdout: '[{"id":7,"enforcement":"active"}]' },
  'gh api -X GET repos/example/demo/rulesets/7': { stdout: JSON.stringify({ id: 7, name: 'Main', target: 'branch', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'] } }, rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }] }) },
  'gh api -X GET repos/example/demo': { stdout: JSON.stringify(repo) },
});

test('forge-settings: the settings of a repository, compared to the policy', async () => {
  const corral = fakeCorral({ fleet: [{ name: 'demo', dir: '/w/demo', cloned: true, enabled: true }], exec: answers([]) });
  const v = (await plugin.check({ repo: 'demo' }, corral)).view;
  const state = Object.fromEntries(v.rows.map((r) => [r.id, r.cells.state]));
  assert.equal(state['branch-ruleset'], 'conform');
  assert.equal(state['tag-ruleset'], 'to fix');
  assert.equal(state['push-protection'], 'to fix');
  assert.equal(state['workflow-token'], 'to fix');
  assert.equal(state['delete-branch'], 'to fix');
  assert.equal(state.wiki, 'to fix');
  assert.equal(state.alerts, 'conform');
});

test('forge-settings: applying the selected settings writes only those that are not conform', async () => {
  const writes = [];
  const corral = fakeCorral({ fleet: [{ name: 'demo', dir: '/w/demo', cloned: true, enabled: true }], exec: answers(writes) });
  await plugin.apply({ repo: 'demo', ids: 'delete-branch,tag-ruleset,branch-ruleset' }, corral);
  assert.equal(writes.length, 2);
  assert.ok(writes.some((l) => l.includes('-X PATCH') && l.endsWith('repos/example/demo')));
  assert.ok(writes.some((l) => l.includes('-X POST') && l.endsWith('repos/example/demo/rulesets')));
});

test('forge-settings: the fleet asks nothing of the forge until repositories are chosen', async () => {
  const corral = fakeCorral({ fleet: [{ name: 'demo', dir: '/w/demo', cloned: true, enabled: true }, { name: 'other', dir: '/w/other', cloned: true, enabled: true }], exec: answers([]) });
  const pick = await plugin.fleet({}, corral);
  assert.equal(corral.calls.filter((c) => c.line?.startsWith('gh')).length, 0);
  assert.deepEqual(pick.view.rows.map((r) => r.cells.state), ['not checked', 'not checked']);
  const done = await plugin.fleet({ ids: 'demo' }, corral);
  assert.deepEqual(done.view.rows.map((r) => r.id), ['demo']);
  const again = await plugin.fleet({}, corral);
  assert.match(again.view.actions.map((a) => a.label).join(' '), /Check the last ones \(1\)/);
});

test('one setting on the fleet: only that one is written, after one confirmation, and what conforms is left alone', async () => {
  const fleet = [{ name: 'demo', dir: '/w/demo', cloned: true, enabled: true }];
  const writes = [];
  let corral = fakeCorral({ fleet, exec: answers(writes), answers: { confirm: false } });
  let r = await plugin.one({}, corral);
  assert.deepEqual(writes, []); assert.equal(r.view.rows[0].cells.state, 'to fix');
  corral = fakeCorral({ fleet, exec: answers(writes) });
  r = await plugin.one({ setting: 'delete-branch' }, corral);
  assert.equal(writes.length, 1); assert.match(writes[0], /PATCH .*repos\/example\/demo$/); assert.equal(r.view.rows[0].cells.state, 'applied');
  r = await plugin.one({ setting: 'auto-merge' }, corral);
  assert.equal(writes.length, 1); assert.equal(r.view.rows[0].cells.state, 'already set');
});
