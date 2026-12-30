'use strict';
// Runs the real entrypoint, healthcheck and get-token as processes, as the current
// user, with stub `ob`, `su-exec` and `pgrep` on PATH. See tests/README.md.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { sandboxProcesses } = require('./process-scope.js');

const REPO = path.dirname(__dirname);
const STUBS = path.join(__dirname, 'stubs');
const TIMEOUT_MS = 60_000; // only a backstop: a busy host can be very slow
// Where the image installs the scripts, to test those instead of the repo's.
const { INSTALLED_BIN } = process.env;
// The names the Dockerfile gives the scripts; the others keep their own.
const INSTALLED_NAMES = {
  'entrypoint.sh': 'docker-entrypoint',
  'healthcheck.sh': 'healthcheck',
  'get-token.sh': 'get-token',
};
const USER = `${process.getuid()}:${process.getgid()}`;

function findOnPath(command) {
  return process.env.PATH.split(':')
    .map((dir) => path.join(dir, command))
    .find((file) => fs.existsSync(file));
}

// The image's shell and utilities are BusyBox. Use them when available.
const busybox = findOnPath('busybox');
if (!busybox) {
  if (process.env.REQUIRE_BUSYBOX) throw new Error('REQUIRE_BUSYBOX is set but busybox was not found on PATH');
  console.error('WARNING: busybox not found; testing with the system sh instead of the shell used in the image');
}
const applets = busybox ? spawnSync(busybox, ['--list'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean) : [];
// Debian's BusyBox has no pgrep; Alpine's does.
const realPgrep = applets.includes('pgrep')
  ? [busybox, 'pgrep']
  : [findOnPath('pgrep')];
if (!realPgrep[0]) throw new Error('pgrep was not found on PATH (Debian/Ubuntu: apt install procps)');

class Sandbox {
  // `t` is the node:test context; everything is cleaned up when that test ends.
  constructor(t) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-headless-test-'));
    this.vault = path.join(this.dir, 'vault');
    this.runtimeHome = path.join(this.dir, 'home');
    this.config = path.join(this.dir, 'config');
    this.rules = [];
    this.stdin = undefined; // a file to give the scripts as standard input

    // PATH is the stubs, then BusyBox, then node (which the scripts also use).
    this.bin = path.join(this.dir, 'bin');
    fs.mkdirSync(this.bin);
    for (const applet of applets) fs.symlinkSync(busybox, path.join(this.bin, applet));
    this.#link('node', process.execPath);
    for (const stub of fs.readdirSync(STUBS)) this.#link(stub, path.join(STUBS, stub));

    // The repo's scripts, laid out as the image installs them.
    this.scripts = path.join(this.dir, 'scripts');
    fs.mkdirSync(this.scripts);
    for (const script of fs.readdirSync(REPO).filter((name) => name.endsWith('.sh'))) {
      fs.symlinkSync(path.join(REPO, script), path.join(this.scripts, INSTALLED_NAMES[script] ?? script));
    }

    // Not inherited from the host: only what a container would be given.
    this.env = {
      PATH: busybox ? this.bin : `${this.bin}:${process.env.PATH}`,
      SANDBOX: this.dir,
      REAL_PGREP: JSON.stringify(realPgrep),
      PUID: String(process.getuid()),
      PGID: String(process.getgid()),
      RUNTIME_HOME: this.runtimeHome,
      XDG_CONFIG_HOME: this.config,
      VAULT_PATH: this.vault,
      OBSIDIAN_AUTH_TOKEN: 'test-token',
    };
    t.after(() => this.#cleanup());
  }

  #link(name, target) {
    fs.rmSync(path.join(this.bin, name), { force: true });
    fs.symlinkSync(target, path.join(this.bin, name));
  }

  async #cleanup() {
    for (let left; (left = this.processes()).length; await sleep(20)) {
      for (const { pid } of left) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  // Decide how matching `ob` calls end: { when: [words], stdout, stderr, exit },
  // or with `runs: true`, that they run until SIGTERM or SIGINT and then take
  // `stopsAfter` ms to finish, or with `waitsFor: file`, once that file exists.
  // With `token`, a login saves that token, unless it finds an existing one.
  // Earlier rules win. Without a rule, `ob` succeeds silently, `ob sync-status
  // --json` reports some other vault, and `ob sync --continuous` runs until
  // SIGTERM or SIGINT.
  ob(rule) {
    this.rules.push(rule);
  }

  // Make `ob sync-status` answer as it does for a vault that is set up.
  configured(vaultName, vaultPath = this.vault, vaultId = 'id-of-' + vaultName) {
    this.ob({ when: ['sync-status', vaultPath], stdout: JSON.stringify({ vaultId, vaultName, vaultPath }) });
  }

  // Make `ob sync-status` fail as it does for a path with no configuration.
  unconfigured(vaultPath = this.vault) {
    this.ob({ when: ['sync-status', vaultPath], exit: 3, stderr: `No sync configuration found for ${vaultPath}\n` });
  }

  // Send the entrypoint `signal` ('TERM', 'INT') the moment it starts the first
  // command containing `text`, for signals that must land between two steps.
  signalAtStart(text, signal) {
    this.file('signal-at-start', `${signal} ${text}\n`);
  }

  signalSent() {
    return !fs.existsSync(path.join(this.dir, 'signal-at-start'));
  }

  file(name, content) {
    const file = path.join(this.dir, name);
    fs.writeFileSync(file, content);
    return file;
  }

  // Save `content` as the config ob keeps for a vault id. Returns the file.
  savedConfig(vaultId, content) {
    const file = path.join(this.config, 'obsidian-headless/sync', vaultId, 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }

  // The token `ob` has saved, or undefined. Given a value, saves that first.
  savedToken(value) {
    const file = path.join(this.config, 'obsidian-headless/auth_token');
    if (value !== undefined) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, value);
    }
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
  }

  entrypoint(env, args = []) {
    return this.#script('docker-entrypoint', args, env);
  }

  healthcheck(env) {
    return this.#script('healthcheck', [], env);
  }

  #script(name, args, env) {
    // Run directly, as Docker and Podman do, so its mode and #! line count too.
    if (INSTALLED_BIN) return this.#spawn(path.join(INSTALLED_BIN, name), args, env);
    const [command, ...prefix] = busybox ? [busybox, 'sh'] : ['sh'];
    return this.#spawn(command, [...prefix, path.join(this.scripts, name), ...args], env);
  }

  // Start a continuous sync without the entrypoint, for the healthcheck to find.
  startSync(vaultPath = this.vault) {
    return this.startOb(['sync', '--continuous', '--path', vaultPath]);
  }

  // Start any other `ob` command the same way.
  async startOb(argv) {
    const run = this.#spawn(path.join(this.bin, 'ob'), argv);
    await this.until(() => this.calls(argv[0]).some((call) => call.pid === run.pid), `ob ${argv[0]} to start`);
    return run;
  }

  // Returns at once: { pid, stdout, stderr, kill(signal), done }. `done`
  // resolves with { code, signal, stdout, stderr }. A variable given as
  // undefined is left unset.
  #spawn(command, args, env = {}) {
    fs.writeFileSync(path.join(this.dir, 'ob-rules.json'), JSON.stringify(this.rules));
    const stdin = this.stdin ? fs.openSync(this.stdin, 'r') : 'ignore';
    const child = spawn(command, args, {
      cwd: this.dir,
      env: { ...this.env, ...env },
      stdio: [stdin, 'pipe', 'pipe'],
    });
    if (this.stdin) fs.closeSync(stdin);
    const run = { pid: child.pid, stdout: '', stderr: '', kill: (signal) => child.kill(signal) };
    child.stdout.on('data', (data) => (run.stdout += data));
    child.stderr.on('data', (data) => (run.stderr += data));
    run.done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${args.join(' ')} still running after ${TIMEOUT_MS} ms\n${run.stdout}${run.stderr}`));
      }, TIMEOUT_MS);
      child.on('error', reject);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout: run.stdout, stderr: run.stderr });
      });
    });
    run.done.catch(() => {}); // reported to whoever awaits it
    return run;
  }

  #log(name) {
    const file = path.join(this.dir, name);
    if (!fs.existsSync(file)) return [];
    // What follows the last newline is a line still being written.
    return fs.readFileSync(file, 'utf8').split('\n').slice(0, -1);
  }

  // Entries of the `ob` stub's log that have `key`: argv, signal or stopped.
  #obLog(key) {
    return this.#log('ob.log').map((line) => JSON.parse(line)).filter((entry) => entry[key]);
  }

  // `ob` calls so far, oldest first: { argv, env, user, stdin, pid }.
  calls(subcommand) {
    const calls = this.#obLog('argv');
    return subcommand ? calls.filter((call) => call.argv[0] === subcommand) : calls;
  }

  argvs(subcommand) {
    return this.calls(subcommand).map((call) => call.argv);
  }

  // Settings sent for a vault path as { '--option': value }, across however
  // many `ob sync-config` calls carried them; the last value wins.
  settings(vaultPath) {
    const settings = {};
    for (const [, ...options] of this.argvs('sync-config')) {
      const pairs = [];
      for (let i = 0; i < options.length; i += 2) pairs.push([options[i], options[i + 1]]);
      const { '--path': target, ...rest } = Object.fromEntries(pairs);
      if (target === vaultPath) Object.assign(settings, rest);
    }
    return settings;
  }

  // Signals received by running `ob` calls: { signal, pid }.
  signals() {
    return this.#obLog('signal');
  }

  // Pids of `ob` calls that finished in their own time after a signal.
  stopped() {
    return this.#obLog('stopped').map(({ pid }) => pid);
  }

  // Privilege drops so far, as "<uid:gid> <caller's HOME>".
  privilegeDrops() {
    return this.#log('su-exec.log');
  }

  processes() {
    return sandboxProcesses(this.dir);
  }

  async until(condition, what) {
    const deadline = Date.now() + TIMEOUT_MS;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await sleep(20);
    }
  }
}

module.exports = { Sandbox, USER };
