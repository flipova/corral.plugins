'use strict';
/**
 * A stand-in for the `corral` object a command receives, for the tests of a plugin: what it writes goes to `lines`,
 * `exec` answers from the table given (program and arguments joined by spaces, a string or a RegExp), the fleet and the
 * settings come from the options, and storage stays in memory.
 *
 *   const { fakeCorral } = require('../../../tools/fake-corral.cjs');
 *   const corral = fakeCorral({ fleet: [{ name: 'app', dir: '/tmp/app', cloned: true, enabled: true }],
 *     exec: { 'gh run list': { stdout: '[]' } } });
 *   const result = await plugin.mycommand({ repo: 'app' }, corral);
 */
function fakeCorral({ fleet = [], env = {}, exec = {}, answers = {}, files = {}, ecosystem = null, release = {}, forge = {}, terminals = [], phones = 0, features = [] } = {}) {
  const lines = [];
  const calls = [];
  const looks = [];
  const store = new Map();
  const match = (line) => {
    for (const [key, value] of Object.entries(exec)) {
      const re = key.startsWith('/') && key.lastIndexOf('/') > 0 ? new RegExp(key.slice(1, key.lastIndexOf('/'))) : null;
      if (re ? re.test(line) : line.startsWith(key)) return typeof value === 'function' ? value(line) : value;
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  return {
    lines, calls, files, looks, features,
    // what the command shows while it goes on, kept as it was at that moment
    show: async (view) => { looks.push(JSON.parse(JSON.stringify(view))); },
    plugin: 'test',
    language: 'en',
    os: { platform: process.platform, arch: process.arch, release: 'test' },
    out: async (text, tone = '') => { lines.push({ text: String(text), tone }); },
    fleet: async () => fleet,
    env: async (key) => env[key] ?? '',
    pick: async (items) => answers.pick ?? items[0],
    input: async () => answers.input ?? '',
    confirm: async () => answers.confirm ?? true,
    exec: async (program, args = [], options = {}) => { const line = [program, ...args].join(' '); calls.push({ line, options }); return { code: 0, stdout: '', stderr: '', ...match(line) }; },
    terminal: async (name, list, options) => { calls.push({ terminal: name, lines: list, options }); },
    fetchJson: async (url) => { throw new Error('no network in tests: ' + url); },
    readFile: async (file) => { if (!(file in files)) throw new Error('no file ' + file); return files[file]; },
    list: async (dir) => Object.keys(files).filter((f) => f.startsWith(dir)),
    page: async (file) => ({ text: files[file] ?? '', images: {}, modified: '' }),
    terminals: { list: async () => terminals, phones: async () => phones, text: async () => '', screen: async (id) => { calls.push({ screen: id }); return ''; }, show: async (id) => { calls.push({ show: id }); }, forget: async () => { calls.push({ forget: true }); return phones; }, type: async (id, text) => { calls.push({ type: id, text }); }, key: async (id, name) => { calls.push({ key: id, name }); }, close: async (id) => { calls.push({ close: id }); }, create: async ({ cwd } = {}) => { calls.push({ create: cwd }); const id = 't' + (terminals.length + 1); terminals = [...terminals, { id, name: 'new', active: true }]; return id; } },
    writeFile: async (file, text) => { files[file] = text; },
    run: async (line) => { calls.push({ run: line }); return ''; },
    ecosystem: async () => ecosystem,
    release: async (repo) => release[repo] ?? null,
    connector: async () => null,
    vault: { resolve: async () => ({}), plan: async () => [], keys: async () => [], inventory: async () => [], targets: async () => ({ entries: [], missing: [] }), compare: async (entries) => entries.map((e) => ({ ...e, value: undefined, state: 'absent' })), update: async (entries) => ({ updated: entries.map((e) => ({ scope: e.scope, key: e.key, env: e.env, was: 'different' })), same: [] }) },
    // the forge of the fleet: forge.kind (github by default), forge.keys { repo: [entries] }, forge.call(repo, route, init)
    forge: {
      info: async (repo) => ({ kind: forge.kind || 'github', label: forge.label || 'GitHub', host: 'github.com', org: 'flipova', repo, web: `https://github.com/flipova/${repo}`, settings: `https://github.com/flipova/${repo}/settings/secrets/actions`, environments: forge.kind !== 'gitea', orgLevel: true }),
      keys: async (repo) => ({ kind: forge.kind || 'github', label: forge.label || 'GitHub', keys: (forge.keys || {})[repo] || [], problems: [] }),
      publish: async (repo, envName, keys) => { calls.push({ publish: { repo, env: envName, keys } }); return forge.publish ? forge.publish(repo, envName, keys) : { sent: keys, empty: [], failed: [] }; },
      // the template, the vault and the forge side by side: forge.check { repo: answer }, and what applying it gives
      check: async (repo, options) => { calls.push({ check: repo, maxAge: options?.maxAge }); return (forge.check || {})[repo] || { governed: false }; },
      apply: async (repo, options) => { calls.push({ apply: repo, ...options }); return { sent: [], removed: [], failed: [], fill: [], choose: [], describe: [], ...(typeof forge.apply === 'function' ? forge.apply(repo, options) : forge.apply) }; },
      remove: async (entries) => { calls.push({ remove: entries }); return { removed: entries, failed: [] }; },
      call: async (repo, route, init = {}) => { calls.push({ forge: `${init.method || 'GET'} ${route}`, repo, body: init.body }); return forge.call ? forge.call(repo, route, init) : null; },
    },
    secrets: { get: async (k) => store.get('secret:' + k) ?? '', set: async (k, v) => { store.set('secret:' + k, v); } },
    storage: { get: async (k) => store.get(k) ?? null, set: async (k, v) => { store.set(k, v); } },
  };
}
module.exports = { fakeCorral };
