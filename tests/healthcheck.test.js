'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Sandbox, USER } = require('./harness.js');

// The publish workflow expects this message too.
const NOT_RUNNING = 'unhealthy: no ob sync process running\n';

describe('healthcheck', { concurrency: true }, () => {
  test('is healthy when a sync is running and the vault status is good', async (t) => {
    const box = new Sandbox(t);
    await box.startSync();
    const { code, stdout } = await box.healthcheck().done;

    assert.equal(code, 0, stdout);
    assert.deepEqual(box.argvs('sync-status'), [['sync-status', '--path', box.vault]]);
  });

  test('is unhealthy when no sync process is running', async (t) => {
    const box = new Sandbox(t);
    const { code, stdout } = await box.healthcheck().done;

    assert.deepEqual([code, stdout], [1, NOT_RUNNING]);
  });

  // `sync-status` succeeds for a vault that is already set up, so only the
  // process check can tell that startup has not finished.
  for (const [command, env] of [
    ['sync-setup', { VAULT_NAME: 'Renamed' }],
    ['sync-config', { VAULT_NAME: 'Notes' }],
  ]) {
    test(`is unhealthy while startup runs ${command} on a configured vault, then healthy`, async (t) => {
      const box = new Sandbox(t);
      box.configured('Notes');
      const release = path.join(box.dir, 'release');
      box.ob({ when: [command], waitsFor: release });
      box.entrypoint(env);
      await box.until(() => box.calls(command).length, `${command} to start`);
      const during = await box.healthcheck(env).done;
      assert.deepEqual([during.code, during.stdout], [1, NOT_RUNNING]);

      fs.writeFileSync(release, '');
      await box.until(() => box.calls('sync').length, 'the sync to start');
      const after = await box.healthcheck(env).done;
      assert.equal(after.code, 0, after.stdout);
    });
  }

  for (const [what, argv] of [
    ['a one-off sync', ['sync', '--path', '/vault']],
    ['setup of a vault named like a sync', ['sync-setup', '--vault', 'ob sync --continuous', '--path', '/vault']],
  ]) {
    test(`does not take ${what} for continuous sync`, async (t) => {
      const box = new Sandbox(t);
      box.ob({ when: [argv[0]], runs: true });
      await box.startOb(argv);
      const { code, stdout } = await box.healthcheck().done;

      assert.deepEqual([code, stdout], [1, NOT_RUNNING]);
    });
  }

  test('ignores sync processes that belong to something else', async (t) => {
    const other = new Sandbox(t);
    await other.startSync();
    const { code, stdout } = await new Sandbox(t).healthcheck().done;

    assert.deepEqual([code, stdout], [1, NOT_RUNNING]);
  });

  test('is unhealthy when the vault status fails', async (t) => {
    const box = new Sandbox(t);
    box.unconfigured();
    await box.startSync();
    const { code, stdout } = await box.healthcheck().done;

    assert.equal(code, 1);
    assert.equal(stdout, `unhealthy: sync-status failed for ${box.vault}\n`);
  });

  test('checks every numbered vault and names the unhealthy one', async (t) => {
    const box = new Sandbox(t);
    const [notes, work] = [path.join(box.vault, 'My Notes'), path.join(box.vault, 'Work')];
    box.unconfigured(work);
    await box.startSync(notes);
    const { code, stdout } = await box.healthcheck({ VAULT_NAME_1: 'My Notes', VAULT_NAME_2: 'Work' }).done;

    assert.equal(code, 1);
    assert.equal(stdout, `unhealthy: sync-status failed for ${work}\n`);
    assert.deepEqual(box.argvs('sync-status'), [
      ['sync-status', '--path', notes],
      ['sync-status', '--path', work],
    ]);
  });

  test('is healthy in one-shot mode without a sync process', async (t) => {
    const box = new Sandbox(t);
    assert.equal((await box.healthcheck({ SYNC_ONESHOT: 'true' }).done).code, 0);
    assert.deepEqual(box.calls(), []);
  });

  test('does not load the token', async (t) => {
    const box = new Sandbox(t);
    await box.startSync();
    const env = { OBSIDIAN_AUTH_TOKEN: undefined, OBSIDIAN_AUTH_TOKEN_FILE: box.file('token', 'token-from-file\n') };

    assert.equal((await box.healthcheck(env).done).code, 0);
    assert.equal(box.calls('sync-status')[0].env.OBSIDIAN_AUTH_TOKEN, undefined);
  });

  test('leaves secrets it cannot use to startup', async (t) => {
    const box = new Sandbox(t);
    await box.startSync();
    const missing = path.join(box.dir, 'missing');
    const { code, stdout, stderr } = await box.healthcheck({
      OBSIDIAN_AUTH_TOKEN: undefined,
      OBSIDIAN_AUTH_TOKEN_FILE: missing,
      VAULT_PASSWORD_FILE: missing,
      VAULT_NAME_1: 'Notes',
      VAULT_PASSWORD_1_FILE: missing,
    }).done;

    assert.deepEqual({ code, stdout, stderr }, { code: 0, stdout: '', stderr: '' });
  });

  test('uses the production paths when nothing overrides them', async (t) => {
    const box = new Sandbox(t);
    await box.startSync();
    const env = { RUNTIME_HOME: undefined, XDG_CONFIG_HOME: undefined, VAULT_PATH: undefined };

    assert.equal((await box.healthcheck(env).done).code, 0);
    assert.deepEqual(box.privilegeDrops(), [`${USER} /run/obsidian-home`]);
    const [status] = box.calls('sync-status');
    assert.deepEqual(status.argv, ['sync-status', '--path', '/vault']);
    assert.equal(status.env.XDG_CONFIG_HOME, '/data/config');
  });
});
