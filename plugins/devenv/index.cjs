'use strict';
/**
 * Work environments: what a kind of project needs on this computer, checked and installed in (almost) one click.
 * Data in stacks.json (kinds of project) and tools.json (tools, per system). Installations never run hidden: the
 * commands are shown, confirmed, then typed in a VS Code terminal you can follow (passwords, prompts).
 */
const fs = require('node:fs');
const path = require('node:path');
const TOOLS = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools.json'), 'utf8'));
const STACKS = JSON.parse(fs.readFileSync(path.join(__dirname, 'stacks.json'), 'utf8'));
delete TOOLS.$doc; delete STACKS.$doc;

const OS_NAME = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
const cmp = (a, b) => { const x = String(a).split(/[._-]/).map(n => parseInt(n, 10) || 0), y = String(b).split(/[._-]/).map(n => parseInt(n, 10) || 0); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
const applies = (tool, platform) => !tool.os || tool.os.includes(platform);

async function linuxManager(corral) {
  for (const [id, program] of [['apt', 'apt-get'], ['dnf', 'dnf'], ['pacman', 'pacman']]) {
    const r = await corral.exec(program, ['--version'], { timeout: 8000 }).catch(() => null);
    if (r && r.code === 0) return id;
  }
  return '';
}

/** The command that installs a tool here, or '' (then the page where to get it). */
function installCommand(tool, platform, manager) {
  const i = tool.install || {};
  if (platform === 'win32') return i.win || i.any || '';
  if (platform === 'darwin') return i.mac || i.any || '';
  return (manager && i[manager]) || i.linux || i.any || '';
}

async function version(tool, corral) {
  const [program, ...args] = (corral.os.platform === 'win32' && tool.checkWin) || tool.check;
  const r = await corral.exec(program, args, { timeout: 20000 }).catch(() => null);
  if (!r || (r.code !== 0 && !(r.stdout || r.stderr))) return null;
  const text = (r.stdout || '') + '\n' + (r.stderr || '');
  if (r.code !== 0 && /not (?:found|recognized)|introuvable|n.est pas reconnu/i.test(text)) return null;
  const m = new RegExp(tool.re).exec(text);
  return m ? m[1].replace(/_/g, '.') : (r.code === 0 ? '?' : null);
}

const latestCache = new Map();
async function latest(tool, corral) {
  if (!tool.latest) return '';
  if (latestCache.has(tool.latest.product)) return latestCache.get(tool.latest.product);
  let value = '';
  try {
    const cycles = await corral.fetchJson('https://endoflife.date/api/' + tool.latest.product + '.json');
    const live = (Array.isArray(cycles) ? cycles : []).filter(c => !c.eol || (typeof c.eol === 'string' && c.eol > new Date().toISOString().slice(0, 10)));
    const pick = tool.latest.lts ? live.find(c => c.lts) : live[0];
    value = pick?.latest || '';
  } catch { /* offline: the check goes on without it */ }
  latestCache.set(tool.latest.product, value);
  return value;
}

async function detectIn(dir, corral) {
  const files = await corral.list(dir).catch(() => []);
  const found = [];
  for (const [id, s] of Object.entries(STACKS)) {
    for (const marker of s.markers || []) {
      const [file, needle] = marker.split(':');
      const re = new RegExp('^' + file.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$');
      const name = files.find(n => re.test(n));
      if (!name) continue;
      if (needle && !(await corral.readFile(path.join(dir, name)).catch(() => '')).includes(needle)) continue;
      found.push(id); break;
    }
  }
  // the more precise kinds win over the general ones
  if (found.includes('react-native') || found.includes('expo')) return found.filter(x => x !== 'web-node');
  if (found.includes('android')) return found.filter(x => x !== 'java');
  return found;
}

async function chooseStack(args, corral) {
  if (args.stack && STACKS[args.stack]) return args.stack;
  const detected = new Set();
  for (const r of (await corral.fleet()).filter(r => r.cloned)) for (const s of await detectIn(r.dir, corral)) detected.add(s);
  const items = [...Object.entries(STACKS)].sort(([a], [b]) => Number(detected.has(b)) - Number(detected.has(a))).map(([id, s]) => ({ label: s.name, description: detected.has(id) ? 'detected in the fleet' : '', id }));
  const pick = await corral.pick(items, { title: 'Kind of project' });
  if (!pick) throw new Error('No kind of project chosen.');
  return pick.id;
}

async function survey(stackId, corral, withOptional) {
  const platform = corral.os.platform;
  const manager = platform === 'linux' ? await linuxManager(corral) : '';
  const stack = STACKS[stackId];
  const ids = [...stack.required.map(id => [id, true]), ...((withOptional ? stack.optional : stack.optional) || []).map(id => [id, false])];
  const rows = [];
  for (const [id, required] of ids) {
    const tool = TOOLS[id];
    if (!tool || !applies(tool, platform)) continue;
    const [have, last] = await Promise.all([version(tool, corral), latest(tool, corral)]);
    const tooOld = have && have !== '?' && tool.min && cmp(have, tool.min) < 0;
    const behind = have && have !== '?' && last && cmp(have, last) < 0;
    rows.push({ id, tool, required, have, last, tooOld, behind, install: installCommand(tool, platform, manager) });
  }
  return { stack, platform, manager, rows };
}

const label = r => (!r.have ? (r.required ? 'missing' : 'missing (optional)') : r.tooOld ? 'too old (needs ' + r.tool.min + ')' : r.behind ? 'update available' : 'ok');
const tone = r => (!r.have ? (r.required ? 'bad' : 'off') : r.tooOld ? 'bad' : r.behind ? 'warn' : 'ok');

module.exports = {
  async stacks(_args, corral) {
    return { rows: Object.entries(STACKS).map(([id, s]) => ({ name: s.name + ' (' + id + ')', detail: s.required.map(t => TOOLS[t]?.name || t).join(', ') + (s.optional?.length ? ' · optional: ' + s.optional.map(t => TOOLS[t]?.name || t).join(', ') : ''), state: 'info' })) };
  },

  async detect(_args, corral) {
    const rows = [];
    for (const r of await corral.fleet()) {
      if (!r.cloned) { rows.push({ name: r.name, detail: 'not cloned', state: 'off' }); continue; }
      const s = await detectIn(r.dir, corral);
      rows.push({ name: r.name, detail: s.length ? s.map(x => STACKS[x].name).join(', ') : 'nothing recognized', state: s.length ? 'ok' : 'off' });
    }
    return { rows };
  },

  async check(args, corral) {
    const id = await chooseStack(args, corral);
    const s = await survey(id, corral, true);
    corral.out(s.stack.name + ' on ' + OS_NAME[s.platform] + (s.manager ? ' (' + s.manager + ')' : '') + ': ' + s.rows.filter(r => r.required && (!r.have || r.tooOld)).length + ' missing', 'info');
    if (s.stack.note) corral.out(s.stack.note, 'dim');
    return { rows: s.rows.map(r => ({ name: r.tool.name, detail: (r.have ? 'installed ' + r.have : 'not found') + (r.last ? ' · latest ' + r.last : '') + (!r.have || r.tooOld ? ' · ' + (r.install || r.tool.url) : ''), state: tone(r), status: label(r) })) };
  },

  async setup(args, corral) {
    const id = await chooseStack(args, corral);
    const s = await survey(id, corral, args.optional === 'yes');
    const todo = s.rows.filter(r => (!r.have || r.tooOld) && (r.required || args.optional === 'yes'));
    if (!todo.length) { corral.out(s.stack.name + ': everything is there.', 'ok'); return { rows: s.rows.map(r => ({ name: r.tool.name, detail: 'installed ' + r.have, state: tone(r) })) }; }
    const runnable = todo.filter(r => r.install);
    const manual = todo.filter(r => !r.install);
    if (runnable.length) {
      const ok = await corral.confirm('Install ' + runnable.length + ' tool(s) for ' + s.stack.name + '?', runnable.map(r => r.tool.name + ': ' + r.install).join('\n') + '\n\nThe commands are typed in a terminal you can follow (an administrator password may be asked).');
      if (ok) await corral.terminal('Corral · ' + s.stack.name, runnable.map(r => r.install));
    }
    for (const r of manual) corral.out(r.tool.name + ': install it from ' + r.tool.url + (r.tool.note ? ' · ' + r.tool.note : ''), 'warn');
    for (const r of runnable) if (r.tool.note) corral.out(r.tool.name + ': ' + r.tool.note, 'dim');
    corral.out('When the terminal is done, run "Check an environment" again.', 'info');
    return { rows: todo.map(r => ({ name: r.tool.name, detail: r.install || r.tool.url, state: r.install ? 'info' : 'warn', status: r.install ? 'in the terminal' : 'by hand' })) };
  },
};
