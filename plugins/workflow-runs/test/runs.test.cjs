'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

test('workflow-runs: the runs through the forge of Corral, rerun and delete by route, whatever the forge', async () => {
  const corral = fakeCorral({
    fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }],
    forge: { kind: 'gitlab', label: 'GitLab', call: (repo, route) => (route.startsWith('/actions/runs?') ? { workflow_runs: [
      { id: 7, name: 'pipeline', status: 'completed', conclusion: 'failure', head_branch: 'main', event: 'push', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:05:00Z', html_url: 'u7' },
      { id: 8, name: 'pipeline', status: 'in_progress', conclusion: null, head_branch: 'main', event: 'push', created_at: '2026-12-02T00:00:00Z', html_url: 'u8' },
    ] } : null) },
  });
  const w = await plugin._test.where(corral, 'site');
  assert.equal(w.kind, 'corral');
  const runs = await plugin._test.forge.corral.runs(corral, w, {});
  assert.deepEqual(runs.map((r) => [r.id, r.conclusion, r.status]), [['7', 'failure', 'completed'], ['8', '', 'in_progress']]);
  await plugin._test.forge.corral.rerun(corral, w, '7', true);
  await plugin._test.forge.corral.del(corral, w, '7');
  assert.ok(corral.calls.some((c) => c.forge === 'POST /actions/runs/7/rerun-failed-jobs'));
  assert.ok(corral.calls.some((c) => c.forge === 'DELETE /actions/runs/7'));
  assert.equal(plugin._test.toClean(runs, 'failed').map((r) => r.id).join(), '7', 'a run in progress is never cleaned');
});
