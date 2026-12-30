'use strict';
// Runs the real entrypoint against the real `ob` named by REAL_OB, offline.
// Only `ob sync` and `ob sync-setup` are stubbed. See tests/README.md.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Sandbox } = require('../harness.js');

const { REAL_OB } = process.env;
// Set but wrong is an error, so CI cannot skip these tests by accident.
if (REAL_OB !== undefined && !(path.isAbsolute(REAL_OB) && fs.existsSync(REAL_OB))) {
  throw new Error(`REAL_OB must be the absolute path of an installed ob, got "${REAL_OB}"`);
}
const skip = REAL_OB === undefined && 'REAL_OB is not set to the path of an installed ob';

const SERVER_FILES = [
  'Notes/a.md',
  'Notes/a.png',
  'Notes/a.pdf',
  'Private/b.md',
  'Private/b.png',
  'Archive/c.md',
  '.obsidian/app.json',
  '.obsidian/hotkeys.json',
  '.obsidian-server/app.json',
];

const CUSTOM = {
  CONFLICT_STRATEGY: 'conflict',
  EXCLUDED_FOLDERS: 'Private,Archive',
  FILE_TYPES: 'pdf',
  SYNC_MODE: 'pull-only',
  SYNC_CONFIGS: 'app',
  CONFIG_DIR: '.obsidian-server',
};
const SAVED = {
  conflictStrategy: 'conflict',
  excludedFolders: ['Private', 'Archive'],
  fileTypes: ['pdf'],
  syncMode: 'pull-only',
  configs: ['app'],
  configDir: '.obsidian-server',
};
const DEFAULTS = {
  CONFLICT_STRATEGY: { conflictStrategy: 'merge' },
  EXCLUDED_FOLDERS: { excludedFolders: [] },
  FILE_TYPES: { fileTypes: ['image', 'audio', 'pdf', 'video'] },
  SYNC_MODE: { syncMode: 'bidirectional' },
  SYNC_CONFIGS: { configs: [] },
  CONFIG_DIR: { configDir: '.obsidian' },
};

class Vault {
  // A vault as `ob sync-setup` leaves it, started once with `env`, whose server
  // files have all been seen and none are waiting to download.
  static async startedWith(t, env) {
    const vault = new Vault(t);
    await vault.start(env);
    vault.#seed();
    return vault;
  }

  constructor(t) {
    this.box = new Sandbox(t);
    this.box.env.REAL_OB = REAL_OB;
    this.state = path.join(this.box.config, 'obsidian-headless/sync/vault-id');
    fs.mkdirSync(this.state, { recursive: true });
    fs.writeFileSync(path.join(this.state, 'config.json'), JSON.stringify({
      vaultId: 'vault-id',
      vaultName: 'Notes',
      vaultPath: this.box.vault,
      host: 'sync.invalid',
      encryptionVersion: 0,
      encryptionKey: Buffer.alloc(32).toString('base64'),
      encryptionSalt: 'salt',
      conflictStrategy: 'merge',
      deviceName: '',
    }));
  }

  async start(env) {
    const run = await this.#run(env);
    assert.equal(run.code, 0, run.stderr);
  }

  // Start with settings that ob refuses, for the reason given.
  async rejects(env, reason) {
    const run = await this.#run(env);
    assert.equal(run.code, 1, run.stderr);
    assert.equal(run.stderr.match(reason)?.length, 1, run.stderr);
    assert.deepEqual(fs.readdirSync(this.box.config), ['obsidian-headless'], 'no copy of the state should be left');
  }

  async #run(env) {
    const run = await this.box.entrypoint({ VAULT_NAME: 'Notes', SYNC_ONESHOT: 'true', ...env }).done;
    assert.deepEqual(this.box.argvs('sync-setup'), [], 'the handmade config.json should count as set up');
    return run;
  }

  // Tables are ob's own, so a changed schema fails here.
  #seed() {
    this.#db((db) => {
      const insert = db.prepare('INSERT INTO server_files (path, data) VALUES (?, ?)');
      SERVER_FILES.forEach((file, i) => {
        const data = { path: file, uid: i + 1, size: 1, hash: 'x', ctime: 1, mtime: 1, folder: false, deleted: false };
        insert.run(file, JSON.stringify(data));
      });
    });
    assert.deepEqual(this.pending(), []);
  }

  #db(use) {
    // Loaded here because it warns that it is experimental on older Node.
    const { DatabaseSync } = require('node:sqlite');
    // Opening a missing file would create it.
    const file = path.join(this.state, 'state.db');
    assert.ok(fs.existsSync(file), `ob did not create ${file}`);
    const db = new DatabaseSync(file);
    try {
      return use(db);
    } finally {
      db.close();
    }
  }

  // Server files queued for download.
  pending() {
    return this.#db((db) => db.prepare('SELECT path FROM pending_files').all().map((row) => row.path).sort());
  }

  // Change the saved config by hand.
  edit(changes) {
    const file = path.join(this.state, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...changes }));
  }

  status() {
    return spawnSync(REAL_OB, ['sync-status', '--json', '--path', this.box.vault], {
      env: { PATH: process.env.PATH, HOME: this.box.dir, XDG_CONFIG_HOME: this.box.config },
      encoding: 'utf8',
    });
  }

  settings() {
    const { stdout, stderr, status } = this.status();
    assert.equal(status, 0, stderr);
    const saved = JSON.parse(stdout);
    return Object.fromEntries(Object.keys(SAVED).map((key) => [key, saved[key]]));
  }
}

describe('entrypoint with the real ob', { skip, concurrency: true }, () => {
  test('applies every setting', async (t) => {
    const vault = await Vault.startedWith(t, CUSTOM);
    assert.deepEqual(vault.settings(), SAVED);
  });

  for (const [name, reset] of Object.entries(DEFAULTS)) {
    test(`removing ${name} restores its default and leaves the rest`, async (t) => {
      const vault = await Vault.startedWith(t, CUSTOM);
      await vault.start({ ...CUSTOM, [name]: undefined });
      assert.deepEqual(vault.settings(), { ...SAVED, ...reset });
    });
  }

  for (const [how, env] of [['every setting', CUSTOM], ['no settings', {}]]) {
    test(`restarting with ${how} unchanged keeps the settings and queues nothing`, async (t) => {
      const vault = await Vault.startedWith(t, env);
      const before = vault.settings();
      await vault.start(env);
      assert.deepEqual(vault.settings(), before);
      assert.deepEqual(vault.pending(), []);
    });
  }

  for (const [name, value, others, queued] of [
    ['EXCLUDED_FOLDERS', 'Private', {}, ['Private/b.md', 'Private/b.png']],
    ['EXCLUDED_FOLDERS', 'Private', { FILE_TYPES: 'pdf' }, ['Private/b.md']],
    ['FILE_TYPES', 'pdf', {}, ['Notes/a.png', 'Private/b.png']],
  ]) {
    const kept = Object.keys(others).length ? `, keeping ${Object.keys(others)}` : '';
    test(`clearing ${name}${kept} queues exactly the newly allowed files, once`, async (t) => {
      const vault = await Vault.startedWith(t, { ...others, [name]: value });
      await vault.start(others);
      assert.deepEqual(vault.pending(), queued);
      await vault.start(others);
      assert.deepEqual(vault.pending(), queued);
    });
  }

  // Unless they are queued, a two-way sync takes files missing from the new
  // directory for local deletions and deletes them from the server.
  for (const [how, before, after, queued] of [
    ['removing', { CONFIG_DIR: '.obsidian-server' }, {}, ['.obsidian/app.json']],
    ['setting', {}, { CONFIG_DIR: '.obsidian-server' }, ['.obsidian-server/app.json']],
  ]) {
    test(`${how} CONFIG_DIR queues the synced configs in the new directory`, async (t) => {
      const configs = { SYNC_CONFIGS: 'app' };
      const vault = await Vault.startedWith(t, { ...configs, ...before });
      await vault.start({ ...configs, ...after });
      assert.deepEqual(vault.pending(), queued);
      assert.deepEqual(vault.settings().configs, ['app']);
    });
  }

  // Moving the config directory takes more than one ob call, so a value rejected
  // on the way must not leave the move half done.
  const moved = { CONFIG_DIR: '.obsidian-server' };
  for (const [what, bad, reason] of [
    ['SYNC_MODE', { ...moved, SYNC_MODE: 'pull_only' }, /Invalid sync mode: "pull_only"/g],
    ['CONFLICT_STRATEGY', { ...moved, CONFLICT_STRATEGY: 'newest' }, /Invalid conflict strategy: "newest"/g],
    ['FILE_TYPES', { ...moved, FILE_TYPES: 'images' }, /Invalid file type: "images"/g],
    ['SYNC_CONFIGS', { ...moved, SYNC_CONFIGS: 'app,hotkeys' }, /Invalid config: "hotkeys"/g],
    ['CONFIG_DIR', { CONFIG_DIR: 'config' }, /Invalid config directory: "config"/g],
    ['SYNC_MODE, with fewer SYNC_CONFIGS', { ...moved, SYNC_CONFIGS: 'app', SYNC_MODE: 'pull_only' }, /Invalid sync mode/g],
    ['CONFIG_DIR, with fewer EXCLUDED_FOLDERS', { CONFIG_DIR: 'config', EXCLUDED_FOLDERS: '' }, /Invalid config directory/g],
  ]) {
    test(`a new CONFIG_DIR rejected for a bad ${what} changes nothing, so undoing it queues nothing`, async (t) => {
      const env = { SYNC_CONFIGS: 'app,hotkey', EXCLUDED_FOLDERS: 'Private' };
      const vault = await Vault.startedWith(t, env);
      const before = vault.settings();

      await vault.rejects({ ...env, ...bad }, reason);
      assert.deepEqual(vault.settings(), before);
      assert.deepEqual(vault.pending(), []);

      await vault.start(env);
      assert.deepEqual(vault.settings(), before);
      assert.deepEqual(vault.pending(), []);
    });
  }

  // Startup decides from these exit codes whether to run setup. Setup is stubbed,
  // so what follows it here does not matter.
  for (const [how, status, spoil, setups] of [
    ['a path with no saved config', 3, (vault) => fs.rmSync(vault.state, { recursive: true }), 1],
    ['a missing encryption key', 2, (vault) => vault.edit({ encryptionKey: undefined }), 1],
    ['no saved config for the path, beside a good one for another', 3, (vault) => vault.edit({ vaultPath: '/elsewhere' }), 1],
    // A file where ob expects a directory: unreadable to root too.
    ['saved state it cannot read', 1, (vault) => {
      fs.rmSync(path.dirname(vault.state), { recursive: true });
      fs.writeFileSync(path.dirname(vault.state), '');
    }, 0],
  ]) {
    test(`sync-status exits ${status} for ${how}, and startup ${setups ? 'runs setup' : 'stops'}`, async (t) => {
      const vault = new Vault(t);
      spoil(vault);
      assert.equal(vault.status().status, status);

      const { box } = vault;
      const { code, stderr } = await box.entrypoint({ VAULT_NAME: 'Notes', SYNC_ONESHOT: 'true' }).done;
      assert.equal(box.calls('sync-setup').length, setups, stderr);
      if (!setups) {
        assert.equal(code, 1);
        assert.match(stderr, /could not tell whether vault 'Notes'.*\n.*exited with 1.*\nStatus check failed/);
        assert.deepEqual(box.argvs(), [['sync-status', '--path', box.vault, '--json']]);
      }
    });
  }

  // ob takes these for no config at all, so its exit code alone would run setup.
  for (const [how, spoil] of [
    ['truncated', (file) => fs.truncateSync(file, fs.statSync(file).size - 40)],
    ['empty', (file) => fs.truncateSync(file)],
    ['null', (file) => fs.writeFileSync(file, 'null')],
    ['a directory', (file) => {
      fs.rmSync(file);
      fs.mkdirSync(file);
    }],
    ['unreadable', (file) => fs.chmodSync(file, 0)],
  ]) {
    // Root can read anything, whatever its mode.
    const root = how === 'unreadable' && process.getuid() === 0 && 'needs a user other than root';
    test(`sync-status exits 3 when config.json is ${how}, and startup stops`, { skip: root }, async (t) => {
      const vault = new Vault(t);
      const { box } = vault;
      const file = path.join(vault.state, 'config.json');
      spoil(file);
      assert.equal(vault.status().status, 3);

      const { code, stderr } = await box.entrypoint({ VAULT_NAME: 'Notes', SYNC_ONESHOT: 'true' }).done;
      assert.equal(code, 1, stderr);
      assert.match(stderr, /could not tell whether vault 'Notes'/);
      assert.ok(stderr.includes(file), stderr);
      assert.deepEqual(box.argvs(), [['sync-status', '--path', box.vault, '--json']]);
    });
  }

  test('the healthcheck needs no token, only a configured vault', async (t) => {
    const { box, state } = new Vault(t);
    await box.startSync();
    const env = { OBSIDIAN_AUTH_TOKEN: undefined };
    const healthy = await box.healthcheck(env).done;
    assert.equal(healthy.code, 0, healthy.stdout);

    fs.rmSync(path.join(state, 'config.json'));
    const unhealthy = await box.healthcheck(env).done;
    assert.deepEqual([unhealthy.code, unhealthy.stdout], [1, `unhealthy: sync-status failed for ${box.vault}\n`]);
  });
});
