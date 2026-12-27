'use strict';
/**
 * The sheet of a model (configs/<name>.yml) read and changed line by line: its comments, its order and its layout stay
 * as they were written. Two levels are enough: `key: value`, `section:` then `  key: value`, and lists of `  - key: value`.
 */
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** Lines of a comment as one text: a short line without a full stop is a title. (The head of the file belongs to no setting.) */
const sentences = (notes) => notes.filter(Boolean).reduce((all, l) => (!all ? l : `${all}${all.length < 60 && /[\w\p{L}]$/u.test(all) && /^\p{Lu}/u.test(l) ? '. ' : ' '}${l}`), '');

/** Every setting: { path, section, key, value, help, line }. `help` is the comment written just above. */
function settings(text) {
  const out = [], lines = String(text).split(/\r?\n/);
  let section = '', about = '', item = -1, notes = [];
  lines.forEach((l, line) => {
    const note = /^\s*#\s?(.*)$/.exec(l);
    if (note) { notes.push(note[1].trim()); return; }
    if (!l.trim()) { notes = []; return; }
    const m = /^(\s*)(- )?([A-Za-z_][\w-]*):(?:[ \t]+(.*?))?[ \t]*$/.exec(l), help = out.length ? sentences(notes) : '';
    notes = [];
    if (!m) return;
    const value = m[4] === undefined ? '' : cut(m[4])[0];
    if (!m[1] && !m[2]) {
      item = -1;
      if (value === '') { section = m[3]; about = help; return; }
      section = ''; about = '';
      out.push({ path: m[3], section: '', about: '', key: m[3], value: bare(value), help, line });
      return;
    }
    if (!section) return;
    if (m[2]) item += 1;
    out.push({ path: item < 0 ? `${section}.${m[3]}` : `${section}[${item}].${m[3]}`, section: item < 0 ? section : `${section} ${item + 1}`, about, key: m[3], value: bare(value), help, line });
  });
  return out;
}
/** [the value, the comment that follows it]: a # inside quotes is not a comment. */
const cut = (rest) => { const m = /^\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|.*?)(\s+#.*)?\s*$/.exec(rest); return [m[1].trim(), m[2] || '']; };
const bare = (v) => (/^"(?:[^"\\]|\\.)*"$/.test(v) ? JSON.parse(v) : /^'.*'$/.test(v) ? v.slice(1, -1).replace(/''/g, "'") : v);
const valueOf = (text, path) => settings(text).find((s) => s.path === path)?.value ?? '';

/** A value as YAML reads it back: numbers, words, lists as they are; quoted when a plain one would be misread. */
function written(value, was) {
  const v = String(value).trim();
  if (/[\r\n]/.test(v)) throw new Error('One line only.');
  const number = (x) => /^-?\d+(\.\d+)?(e-?\d+)?$/i.test(x);
  if (number(was) && !number(v)) throw new Error(`A number, like ${was}.`);
  if (/^(true|false)$/.test(was) && !/^(true|false)$/.test(v)) throw new Error('true or false.');
  if (/^\[.*\]$/.test(was) && !/^\[[^[\]{}]*\]$/.test(v)) throw new Error(`A list, like ${was}.`);
  if (number(v) || /^\[[^[\]{}]*\]$/.test(v) || v === '{}') return v;
  return v === '' || /^[\s>|*&!%@`"'{}[\],#?-]|: |\s#|:$/.test(v) || (/^(true|false|null|yes|no|on|off|~)$/i.test(v) && !/^(true|false)$/.test(was)) ? JSON.stringify(v) : v;
}

/** The text with these settings changed ({ path: value }); an unknown path is refused, never added in silence. */
function change(text, values) {
  const known = settings(text), eol = /\r\n/.test(text) ? '\r\n' : '\n', lines = String(text).split(/\r?\n/);
  for (const [path, value] of Object.entries(values)) {
    const s = known.find((x) => x.path === path);
    if (!s) throw new Error(`${path} is not in this sheet.`);
    const l = lines[s.line], head = /^\s*(?:- )?[A-Za-z_][\w-]*:/.exec(l)[0], rest = l.slice(head.length), tail = cut(rest)[1];
    lines[s.line] = `${head} ${written(value, s.value)}${tail}`;
  }
  return lines.join(eol);
}

const line = (version) => { const m = VERSION.exec(version); return m ? `${m[1]}.${m[2]}` : ''; };
const compare = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

/**
 * The version that follows, by what changed: `fix`, a correction (1.0.0 → 1.0.1, the same sheet and the same page on the
 * Hub); `settings`, other data or settings (→ 1.1.0) and `base`, another base or other tasks (→ 2.0.0), each a sheet and
 * a page of its own. `taken`: the versions that exist, so that a number is never used twice.
 */
function following(version, kind, taken = []) {
  const m = VERSION.exec(version);
  if (!m) throw new Error(`${version || 'This sheet'}: a version of three numbers is expected, like 1.0.0.`);
  const [a, b, c] = m.slice(1).map(Number), all = [version, ...taken].filter((v) => VERSION.test(v)).map((v) => v.split('.').map(Number));
  if (kind === 'fix') return `${a}.${b}.${Math.max(c, ...all.filter((x) => x[0] === a && x[1] === b).map((x) => x[2])) + 1}`;
  if (kind === 'settings') return `${a}.${Math.max(b, ...all.filter((x) => x[0] === a).map((x) => x[1])) + 1}.0`;
  if (kind === 'base') return `${Math.max(a, ...all.map((x) => x[0])) + 1}.0.0`;
  throw new Error('What changed: fix, settings or base.');
}

module.exports = { settings, valueOf, change, written, following, line, compare, VERSION };
