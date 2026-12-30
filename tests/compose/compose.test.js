'use strict';
// What the container gets from .env, according to Compose itself. Needs
// `docker compose`, but no daemon. See tests/README.md.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Sandbox } = require('../harness.js');

const REPO = path.join(__dirname, '..', '..');

// A project directory holding this repo's compose.yml and the given .env.
function project(t, dotenv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-headless-compose-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(path.join(REPO, 'compose.yml'), path.join(dir, 'compose.yml'));
  if (dotenv !== undefined) fs.writeFileSync(path.join(dir, '.env'), dotenv);
  return dir;
}

function composeConfig(dir, shell = {}) {
  const { PATH, HOME } = process.env;
  const run = spawnSync('docker', ['compose', 'config', '--format', 'json'], {
    cwd: dir,
    env: { PATH, HOME, ...shell },
    encoding: 'utf8',
  });
  if (run.error) throw run.error;
  return run;
}

// The resolved service, with its environment as the container would see it.
function resolve(t, dotenv, shell) {
  const { status, stdout, stderr } = composeConfig(project(t, dotenv), shell);
  assert.equal(status, 0, stderr);
  const service = JSON.parse(stdout).services['obsidian-sync'];
  // `config` prints a literal $ as $$, so that its output is a valid Compose file.
  const environment = Object.fromEntries(
    Object.entries(service.environment ?? {}).map(([name, value]) => [name, value.replaceAll('$$', () => '$')]),
  );
  return { ...service, environment };
}

test('numbered vaults, their passwords and _FILE forms reach the container', (t) => {
  const { environment } = resolve(
    t,
    `OBSIDIAN_AUTH_TOKEN_FILE=/run/secrets/obsidian_token
VAULT_NAME_1=Personal
VAULT_PASSWORD_1='pa$sword'
VAULT_NAME_2=Work Notes
VAULT_PASSWORD_2_FILE=/run/secrets/vault_password_2
VAULT_NAME_3=Archive
`,
  );

  assert.deepEqual(environment, {
    OBSIDIAN_AUTH_TOKEN_FILE: '/run/secrets/obsidian_token',
    VAULT_NAME_1: 'Personal',
    VAULT_PASSWORD_1: 'pa$sword',
    VAULT_NAME_2: 'Work Notes',
    VAULT_PASSWORD_2_FILE: '/run/secrets/vault_password_2',
    VAULT_NAME_3: 'Archive',
  });
});

test('settings left out of .env keep their defaults', async (t) => {
  const { environment } = resolve(t, 'OBSIDIAN_AUTH_TOKEN=token\nVAULT_NAME=Notes\n');

  const startup = new Sandbox(t);
  startup.configured('Notes');
  const { code, stderr } = await startup.entrypoint({ ...environment, SYNC_ONESHOT: 'true' }).done;
  assert.equal(code, 0, stderr);
  assert.deepEqual(startup.settings(startup.vault), {
    '--device-name': 'obsidian-docker',
    '--conflict-strategy': 'merge',
    '--excluded-folders': '',
    '--file-types': '',
    '--mode': 'bidirectional',
    '--configs': '',
    '--config-dir': '.obsidian',
  });

  // The sandbox replaces the vault path and owner, because startup needs root for
  // the real ones. The healthcheck resolves the same defaults without it.
  const health = new Sandbox(t);
  await health.startSync();
  const unset = { PUID: undefined, PGID: undefined, VAULT_PATH: undefined };
  const check = await health.healthcheck({ ...unset, ...environment }).done;
  assert.equal(check.code, 0, check.stdout);
  const [{ argv, user }] = health.calls('sync-status');
  assert.deepEqual({ argv, user }, { argv: ['sync-status', '--path', '/vault'], user: '1000:1000' });
});

test('shell variables change what Compose uses itself, not container settings', (t) => {
  const service = resolve(t, 'VAULT_NAME=Notes\nVAULT_HOST_PATH=/from/dotenv\n', {
    VAULT_NAME: 'Shell',
    VAULT_PASSWORD: 'shell',
    VAULT_HOST_PATH: '/from/shell',
    GHCR_REPO: 'someone/fork',
  });

  assert.equal(service.environment.VAULT_NAME, 'Notes');
  assert.equal(service.environment.VAULT_PASSWORD, undefined);
  assert.equal(service.volumes.find(({ target }) => target === '/vault').source, '/from/shell');
  assert.equal(service.image, 'ghcr.io/someone/fork:latest');
});

test('a missing .env is an error', (t) => {
  const { status, stderr } = composeConfig(project(t));

  assert.notEqual(status, 0);
  assert.match(stderr, /\.env not found/);
});
