'use strict';
/**
 * The runners as services: ready when the computer starts, whether Corral is open or not.
 *
 * A runner in a container is started again by Docker (--restart unless-stopped), so what has to start with the system is
 * Docker itself. How depends on the system:
 *   Linux            the service of Docker, by systemd: before anyone signs in
 *   Windows, macOS   Docker Desktop (OrbStack, Colima) when the session opens: they do not run without a session
 * A runner without a container (Linux) becomes a systemd service with svc.sh, the script of the official runner.
 *
 * What needs the password of the administrator goes to a terminal, where its command is read before it runs.
 */
const path = require('path');

const LABEL = 'fr.flipova.corral-runners';
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_NAME = 'Corral runners';

const quiet = (corral, program, args, opts = {}) => corral.exec(program, args, { timeout: 20000, ...opts }).then((r) => ({ stdout: '', stderr: '', ...r }), () => ({ code: 1, stdout: '', stderr: '' }));
const quoted = (dir) => `'${String(dir).replace(/'/g, `'\\''`)}'`;

/** Where the Docker of the runners runs: { kind, engine }. kind: systemd, desktop (Linux), windows, mac, other. */
async function engineOf(corral) {
  const info = (await quiet(corral, 'docker', ['info', '--format', '{{.OperatingSystem}}'])).stdout.trim();
  const context = (await quiet(corral, 'docker', ['context', 'show'])).stdout.trim();
  const os = corral.os.platform;
  const desktop = /docker desktop/i.test(info);
  if (os === 'win32') return { kind: desktop ? 'windows' : 'other', engine: info || 'Docker' };
  if (os === 'darwin') {
    if (desktop) return { kind: 'mac', engine: 'Docker Desktop', open: ['/usr/bin/open', '-g', '-a', 'Docker'] };
    if (/orbstack/i.test(`${info} ${context}`)) return { kind: 'mac', engine: 'OrbStack', open: ['/usr/bin/open', '-g', '-a', 'OrbStack'] };
    if (/^colima/.test(context)) {
      const bin = (await quiet(corral, 'which', ['colima'])).stdout.trim();
      if (bin.startsWith('/')) return { kind: 'mac', engine: 'Colima', open: [bin, 'start'], path: `${path.posix.dirname(bin)}:/usr/bin:/bin:/usr/sbin:/sbin` };
    }
    return { kind: 'other', engine: info || context || 'Docker' };
  }
  // Corral inside WSL: its Docker is the one of Windows, unless the distribution has its own
  if (desktop) return { kind: /microsoft/i.test(String(corral.os.release || '')) ? 'windows' : 'desktop', engine: 'Docker Desktop', wsl: true };
  return { kind: 'systemd', engine: 'Docker', wsl: /microsoft/i.test(String(corral.os.release || '')) };
}

const reg = (e, corral, args) => quiet(corral, corral.os.platform === 'win32' ? 'reg' : 'reg.exe', args);

/**
 * Do the runners in containers start with the computer? { on, when, by, engine, can }
 * when: boot (before anyone signs in) or session. by: corral, docker (its own setting) or system.
 */
async function stateOf(corral) {
  const e = await engineOf(corral);
  if (e.kind === 'systemd') {
    const r = await quiet(corral, 'systemctl', ['is-enabled', 'docker']);
    const user = /^enabled/.test(r.stdout.trim()) ? null : await quiet(corral, 'systemctl', ['--user', 'is-enabled', 'docker']);
    const on = /^enabled/.test(r.stdout.trim()) || /^enabled/.test(user?.stdout.trim() || '');
    // no systemd (some WSL distributions, containers): nothing starts by itself
    const can = on || !/not been booted|not found|No such file/i.test(r.stderr);
    return { ...e, on, when: 'boot', by: 'system', can };
  }
  if (e.kind === 'desktop') return { ...e, on: /^enabled/.test((await quiet(corral, 'systemctl', ['--user', 'is-enabled', 'docker-desktop'])).stdout.trim()), when: 'session', by: 'system', can: true };
  if (e.kind === 'windows') {
    const list = (await reg(e, corral, ['query', RUN_KEY])).stdout;
    const own = list.includes(RUN_NAME), docker = /Docker Desktop\s+REG_SZ/.test(list);
    return { ...e, on: own || docker, when: 'session', by: own ? 'corral' : 'docker', can: true };
  }
  if (e.kind === 'mac') {
    const r = await quiet(corral, 'sh', ['-c', `test -f "$HOME/Library/LaunchAgents/${LABEL}.plist"`]);
    return { ...e, on: r.code === 0, when: 'session', by: 'corral', can: true };
  }
  return { ...e, on: false, when: 'session', by: '', can: false };
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** What launchd runs when the session opens. */
const plist = (e) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>${e.open.map((x) => `<string>${xml(x)}</string>`).join('')}</array>
${e.path ? `  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(e.path)}</string></dict>\n` : ''}  <key>RunAtLoad</key><true/>
</dict></plist>
`;

/**
 * Turns it on or off. Returns { done, text } or { terminal, text } when the administrator's password is needed.
 * Turning it off never stops Docker nor a runner that works: it only changes the next start.
 */
async function set(corral, on) {
  const s = await stateOf(corral);
  if (!s.can) return { failed: `${s.engine}: Corral does not know how to start it with this system; use its own setting.` };
  if (s.kind === 'systemd') {
    const rootless = /rootless/.test((await quiet(corral, 'docker', ['info', '--format', '{{.SecurityOptions}}'])).stdout);
    // a Docker without root belongs to its user: it starts before the session only if the user "lingers"
    const lines = rootless
      ? (on ? ['systemctl --user enable docker', 'sudo loginctl enable-linger "$USER"'] : ['systemctl --user disable docker'])
      : (on ? ['sudo systemctl enable docker containerd'] : ['sudo systemctl disable docker docker.socket containerd']);
    return { terminal: lines, text: on ? 'Docker starts with the computer, before anyone signs in' : 'Docker no longer starts with the computer' };
  }
  if (s.kind === 'desktop') {
    const r = await quiet(corral, 'systemctl', ['--user', on ? 'enable' : 'disable', 'docker-desktop']);
    return r.code ? { failed: r.stderr.trim() || 'systemctl failed' } : { done: true, text: on ? 'Docker Desktop starts when your session opens' : 'Docker Desktop no longer starts with your session' };
  }
  if (s.kind === 'windows') {
    if (!on) {
      if (s.by === 'docker') return { failed: 'Docker Desktop starts itself with the session: turn it off in its own settings (General).' };
      const r = await reg(s, corral, ['delete', RUN_KEY, '/v', RUN_NAME, '/f']);
      return r.code ? { failed: r.stderr.trim() || 'reg delete failed' } : { done: true, text: 'Docker Desktop no longer starts with your session' };
    }
    if (s.on) return { done: true, text: 'Docker Desktop already starts with your session' };
    const ps = corral.os.platform === 'win32' ? 'powershell' : 'powershell.exe';
    const find = "$p = @(\"$env:ProgramFiles\\Docker\\Docker\\Docker Desktop.exe\", \"$env:LOCALAPPDATA\\Programs\\DockerDesktop\\Docker Desktop.exe\") | Where-Object { Test-Path $_ } | Select-Object -First 1; if (-not $p) { exit 3 }; $p";
    const exe = (await quiet(corral, ps, ['-NoProfile', '-Command', find])).stdout.trim();
    if (!/Docker Desktop\.exe$/i.test(exe)) return { failed: 'Docker Desktop was not found in its usual folders: turn on "Start Docker Desktop when you sign in" in its settings (General).' };
    const r = await reg(s, corral, ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', `"${exe}"`, '/f']);
    return r.code ? { failed: r.stderr.trim() || 'reg add failed' } : { done: true, text: 'Docker Desktop starts when your Windows session opens' };
  }
  const file = `"$HOME/Library/LaunchAgents/${LABEL}.plist"`;
  const r = on
    ? await quiet(corral, 'sh', ['-c', `mkdir -p "$HOME/Library/LaunchAgents" && cat > ${file}`], { input: plist(s) })
    // unloaded without an error when it was never loaded in this session
    : await quiet(corral, 'sh', ['-c', `launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null; rm -f ${file}`]);
  return r.code ? { failed: r.stderr.trim() || 'the LaunchAgents folder cannot be written' } : { done: true, text: on ? `${s.engine} starts when your macOS session opens` : `${s.engine} no longer starts with your session` };
}

/** The systemd service of a runner without a container (svc.sh writes its name in .service): { on, active, unit }. */
async function unitOf(corral, dir) {
  const unit = (await corral.readFile(path.join(dir, '.service')).catch(() => '')).trim();
  if (!/^actions\.runner\.[\w.@-]+\.service$/.test(unit)) return { on: false, active: false, unit: '' };
  return { unit, on: /^enabled/.test((await quiet(corral, 'systemctl', ['is-enabled', unit])).stdout), active: /^active/.test((await quiet(corral, 'systemctl', ['is-active', unit])).stdout) };
}

/** The lines that make it a service, or undo it. `hooks`: the folder of the scripts that say which job runs. */
function unitLines(dir, on, hooks) {
  if (!on) return [`cd ${quoted(dir)}`, 'sudo ./svc.sh stop; sudo ./svc.sh uninstall'];
  return [
    `cd ${quoted(dir)}`,
    // the runner reads .env at each start: the sign of the job of the moment is the same as in a window
    `cp ${quoted(hooks)}/job-*.sh . && chmod +x job-*.sh && touch .env .sign`,
    'grep -q ^CORRAL_SIGN_DIR= .env || printf "CORRAL_SIGN_DIR=%s\\nACTIONS_RUNNER_HOOK_JOB_STARTED=%s/job-started.sh\\nACTIONS_RUNNER_HOOK_JOB_COMPLETED=%s/job-completed.sh\\n" "$PWD" "$PWD" "$PWD" >> .env',
    'sudo ./svc.sh install "$USER" && sudo ./svc.sh start && sudo ./svc.sh status',
  ];
}

module.exports = { stateOf, set, unitOf, unitLines, engineOf, plist, quoted };
