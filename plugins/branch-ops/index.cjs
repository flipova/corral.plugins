'use strict';
/**
 * Git operations on the canvas of the branches: from the menu of a commit (switch, new branch, cherry-pick, revert,
 * tag) or of a branch (merge into, rebase onto, publish, delete), and by dragging a branch onto another one (merge).
 * Every operation says what it will do and asks first; a conflict stops it with the files concerned, nothing is forced.
 */
const REF = /^[\w.\/-]+$/;
const SHA = /^[0-9a-f]{4,40}$/;
async function repoDir(corral, repo) {
  const r = (await corral.fleet()).find(x => x.name === repo);
  if (!r?.cloned) throw new Error(repo + ' is not cloned.');
  return r.dir;
}
async function git(corral, dir, args, what) {
  const r = await corral.exec('git', args, { cwd: dir, timeout: 120000 });
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout).trim().split('\n').slice(-4).join(' · ');
    throw new Error((what || 'git ' + args[0]) + ': ' + msg);
  }
  return r.stdout.trim();
}
async function clean(corral, dir) {
  const s = await git(corral, dir, ['status', '--porcelain']);
  if (s) throw new Error('Local changes are not committed: commit or save them first (Changes screen).');
}
const done = (dir, text) => ({ refresh: dir, rows: [{ name: text, state: 'ok', status: 'done' }] });
const check = (v, re, what) => { if (!re.test(String(v || ''))) throw new Error(what + ': ' + v); return String(v); };

module.exports = {
  async switch({ repo, ref, sha }, corral) {
    const dir = await repoDir(corral, repo);
    const target = ref ? check(ref, REF, 'branch') : check(sha, SHA, 'commit');
    if (!await corral.confirm('Switch to ' + target + ' ?', ref ? 'The branch becomes the current one.' : 'Detached at this commit: create a branch to keep work done here.')) return;
    await git(corral, dir, ref ? ['switch', target] : ['switch', '--detach', target], 'switch');
    return done(dir, 'On ' + target);
  },
  async branch({ repo, sha, ref }, corral) {
    const dir = await repoDir(corral, repo);
    const at = sha ? check(sha, SHA, 'commit') : check(ref, REF, 'branch');
    const name = await corral.input('Name of the new branch (from ' + at.slice(0, 12) + ')', { value: 'feat/' });
    if (!name) return;
    check(name, REF, 'branch');
    await git(corral, dir, ['check-ref-format', '--branch', name]);
    await git(corral, dir, ['switch', '-c', name, at], 'branch');
    return done(dir, 'Created and switched: ' + name);
  },
  async merge({ repo, source, target, ref }, corral) {
    const dir = await repoDir(corral, repo);
    source = check(source || ref, REF, 'branch');
    if (!target) {
      const list = (await git(corral, dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n').filter(b => b && b !== source);
      const p = await corral.pick(list, { title: 'Merge ' + source + ' into' }); if (!p) return; target = p.id;
    }
    check(target, REF, 'branch');
    if (source === target) throw new Error('Drop the branch on another branch.');
    await clean(corral, dir);
    const count = await git(corral, dir, ['rev-list', '--count', target + '..' + source]);
    if (count === '0') return done(dir, source + ' is already in ' + target);
    if (!await corral.confirm('Merge ' + source + ' into ' + target + ' ?', count + ' commit(s). ' + target + ' becomes the current branch; a conflict stops the merge (nothing is forced).')) return;
    await git(corral, dir, ['switch', target], 'switch');
    const r = await corral.exec('git', ['merge', '--no-ff', '--no-edit', source], { cwd: dir, timeout: 120000 });
    if (r.code !== 0) {
      const files = (await git(corral, dir, ['diff', '--name-only', '--diff-filter=U']).catch(() => '')).split('\n').filter(Boolean);
      return { refresh: dir, rows: [{ name: 'Conflict: resolve in Source Control, then commit (or git merge --abort)', state: 'bad', status: 'conflict' }, ...files.map(f => ({ name: f, state: 'warn', status: 'to resolve' }))] };
    }
    return done(dir, source + ' merged into ' + target);
  },
  async rebase({ repo, source, ref, onto }, corral) {
    const dir = await repoDir(corral, repo);
    source = check(source || ref, REF, 'branch');
    if (!onto) {
      const list = (await git(corral, dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes/origin'])).split('\n').filter(b => b && b !== source && !b.endsWith('/HEAD'));
      const p = await corral.pick(list, { title: 'Rebase ' + source + ' onto' }); if (!p) return; onto = p.id;
    }
    check(onto, REF, 'branch');
    await clean(corral, dir);
    const up = await git(corral, dir, ['rev-parse', '--abbrev-ref', source + '@{upstream}']).catch(() => '');
    if (!await corral.confirm('Rebase ' + source + ' onto ' + onto + ' ?', 'Its commits are replayed on top of ' + onto + '.' + (up ? ' It is published (' + up + '): publishing again would need a force push, which Corral never does; prefer a merge for a shared branch.' : ''))) return;
    await git(corral, dir, ['switch', source], 'switch');
    const r = await corral.exec('git', ['rebase', onto], { cwd: dir, timeout: 180000 });
    if (r.code !== 0) return { refresh: dir, rows: [{ name: 'Conflict: resolve, then git rebase --continue (or --abort)', state: 'bad', status: 'conflict' }] };
    return done(dir, source + ' rebased onto ' + onto);
  },
  async 'cherry-pick'({ repo, sha }, corral) {
    const dir = await repoDir(corral, repo);
    check(sha, SHA, 'commit');
    await clean(corral, dir);
    const cur = await git(corral, dir, ['branch', '--show-current']);
    if (!await corral.confirm('Copy the commit ' + sha.slice(0, 8) + ' onto ' + cur + ' ?', 'A new commit with the same changes.')) return;
    const r = await corral.exec('git', ['cherry-pick', sha], { cwd: dir, timeout: 120000 });
    if (r.code !== 0) return { refresh: dir, rows: [{ name: 'Conflict: resolve, then git cherry-pick --continue (or --abort)', state: 'bad', status: 'conflict' }] };
    return done(dir, sha.slice(0, 8) + ' copied onto ' + cur);
  },
  async revert({ repo, sha }, corral) {
    const dir = await repoDir(corral, repo);
    check(sha, SHA, 'commit');
    await clean(corral, dir);
    if (!await corral.confirm('Undo the commit ' + sha.slice(0, 8) + ' ?', 'A new commit that reverses its changes on the current branch (history is kept).')) return;
    await git(corral, dir, ['revert', '--no-edit', sha], 'revert');
    return done(dir, sha.slice(0, 8) + ' reverted');
  },
  async tag({ repo, sha }, corral) {
    const dir = await repoDir(corral, repo);
    check(sha, SHA, 'commit');
    const name = await corral.input('Tag on ' + sha.slice(0, 8) + ' (a version: v1.2.0; Versions screen to publish it)', { value: 'v' });
    if (!name) return;
    await git(corral, dir, ['check-ref-format', 'refs/tags/' + name]);
    await git(corral, dir, ['tag', '-a', name, '-m', name, sha], 'tag');
    return done(dir, 'Tag ' + name + ' (local: publish it with the branch or from Versions)');
  },
  async publish({ repo, ref }, corral) {
    const dir = await repoDir(corral, repo);
    check(ref, REF, 'branch');
    if (!await corral.confirm('Publish ' + ref + ' on origin ?', 'git push --set-upstream origin ' + ref + ' (never forced).')) return;
    await git(corral, dir, ['push', '--set-upstream', 'origin', ref + ':refs/heads/' + ref], 'push');
    return done(dir, ref + ' published');
  },
  async delete({ repo, ref }, corral) {
    const dir = await repoDir(corral, repo);
    check(ref, REF, 'branch');
    if (await git(corral, dir, ['branch', '--show-current']) === ref) throw new Error('Switch to another branch first.');
    const merged = (await git(corral, dir, ['branch', '--merged', 'HEAD', '--format=%(refname:short)'])).split('\n').includes(ref);
    if (!await corral.confirm('Delete the local branch ' + ref + ' ?', merged ? 'Its work is in the current branch.' : 'NOT merged into the current branch: its commits are only kept by the reflog.')) return;
    await git(corral, dir, ['branch', merged ? '-d' : '-D', ref], 'delete');
    return done(dir, ref + ' deleted');
  },
};
