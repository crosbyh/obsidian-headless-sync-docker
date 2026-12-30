'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Sandbox, USER } = require('./harness.js');

const ONESHOT = { SYNC_ONESHOT: 'true' };

describe('entrypoint, single vault', { concurrency: true }, () => {
  test('sets up an unconfigured vault, then syncs it', async (t) => {
    const box = new Sandbox(t);
    box.unconfigured();
    const { code, stderr } = await box.entrypoint({ ...ONESHOT, VAULT_NAME: 'My Notes', VAULT_PASSWORD: 'p$ss word' }).done;

    assert.equal(code, 0, stderr);
    assert.deepEqual(box.argvs('sync-setup'), [
      ['sync-setup', '--vault', 'My Notes', '--path', box.vault, '--password', 'p$ss word'],
    ]);
    assert.deepEqual(box.argvs('sync'), [['sync', '--path', box.vault]]);
  });

  for (const [how, name] of [['name', 'My Notes'], ['id', 'abc123']]) {
    test(`skips setup when the vault is already configured, matched by ${how}`, async (t) => {
      const box = new Sandbox(t);
      box.configured('My Notes', box.vault, 'abc123');
      const { code, stderr } = await box.entrypoint({ ...ONESHOT, VAULT_NAME: name }).done;

      assert.equal(code, 0, stderr);
      assert.deepEqual(box.argvs('sync-setup'), []);
      assert.deepEqual(box.argvs('sync'), [['sync', '--path', box.vault]]);
    });
  }

  test('sets up again when the path is configured for a different vault', async (t) => {
    const box = new Sandbox(t);
    box.configured('Old Vault');
    const { code, stderr } = await box.entrypoint({ ...ONESHOT, VAULT_NAME: 'New Vault' }).done;

    assert.equal(code, 0, stderr);
    assert.deepEqual(box.argvs('sync-setup'), [['sync-setup', '--vault', 'New Vault', '--path', box.vault]]);
  });

  test('sets up again when the encryption key is missing', async (t) => {
    const box = new Sandbox(t);
    box.ob({ when: ['sync-status'], exit: 2, stderr: 'End-to-end encryption key missing. Run setup again.\n' });
    const { code, stderr } = await box.entrypoint({ ...ONESHOT, VAULT_NAME: 'Notes' }).done;

    assert.equal(code, 0, stderr);
    assert.deepEqual(box.argvs('sync-setup'), [['sync-setup', '--vault', 'Notes', '--path', box.vault]]);
    assert.deepEqual(box.argvs('sync'), [['sync', '--path', box.vault]]);
  });

  for (const [how, status, reported] of [
    ['ob fails unexpectedly', { exit: 1, stderr: 'Status check failed: EACCES\n' }, 'Status check failed: EACCES'],
    ['ob is killed', { exit: 137, stderr: 'Killed\n' }, 'Killed'],
    ['ob prints something other than JSON', { stdout: 'Sync Configuration: Notes\n' }, 'Sync Configuration: Notes'],
    ['ob prints cut-off JSON', { stdout: '{"vaultName":"Notes"' }, '{"vaultName":"Notes"'],
    ['ob prints JSON that names no vault', { stdout: '{"error":"locked"}' }, '{"error":"locked"}'],
    ['ob prints nothing but a warning', { stderr: 'something odd\n' }, 'something odd'],
  ]) {
    for (const [which, env] of [["vault 'Notes'", { VAULT_NAME: 'Notes' }], ['the vault at its path', {}]]) {
      test(`stops, changing nothing, when ${how}, for ${which}`, async (t) => {
        const box = new Sandbox(t);
        box.ob({ when: ['sync-status'], ...status });
        const { code, stderr } = await box.entrypoint({ ...env, SYNC_CONFIGS: 'app' }).done;

        assert.equal(code, 1, stderr);
        assert.ok(stderr.includes(`could not tell whether ${which.replace('its path', box.vault)} is already set up`), stderr);
        assert.ok(stderr.includes(reported), stderr);
        assert.deepEqual(box.argvs(), [['sync-status', '--path', box.vault, '--json']]);
      });
    }
  }

  // ob reports these as no configuration at all. A directory is unreadable to root too.
  for (const [how, spoil] of [
    ['truncated', (file) => fs.writeFileSync(file, '{"vaultName":"Notes","encryptionKey":"c2Vj')],
    ['empty', (file) => fs.writeFileSync(file, '')],
    ['null', (file) => fs.writeFileSync(file, 'null')],
    ['unreadable', (file) => fs.mkdirSync(file)],
  ]) {
    for (const [which, env] of [["vault 'Notes'", { VAULT_NAME: 'Notes' }], ['the vault at its path', {}]]) {
      test(`stops, naming the file, when ob finds no config but a saved one is ${how}, for ${which}`, async (t) => {
        const box = new Sandbox(t);
        box.unconfigured();
        box.savedConfig('good', '{"vaultPath":"/elsewhere"}');
        const file = box.savedConfig('notes', '');
        fs.rmSync(file);
        spoil(file);
        const { code, stderr } = await box.entrypoint(env).done;

        assert.equal(code, 1, stderr);
        assert.ok(stderr.includes(`could not tell whether ${which.replace('its path', box.vault)} is already set up`), stderr);
        assert.ok(stderr.includes(file), stderr);
        assert.match(stderr, /[Rr]estore .* or remove/);
        assert.doesNotMatch(stderr, /sync\/good|c2Vj|no vault has been configured/);
        assert.deepEqual(box.argvs(), [['sync-status', '--path', box.vault, '--json']]);
        // The file is read as the user ob runs as: root could read more.
        assert.equal(box.privilegeDrops().length, 2);
      });
    }
  }

  test('sets up a vault with no saved config when others have good ones', async (t) => {
    const box = new Sandbox(t);
    box.unconfigured();
    box.savedConfig('good', '{"vaultPath":"/elsewhere"}');
    fs.rmSync(box.savedConfig('emptied', ''));
    const { code, stderr } = await box.entrypoint({ ...ONESHOT, VAULT_NAME: 'Notes' }).done;

    assert.equal(code, 0, stderr);
    assert.equal(box.argvs('sync-setup').length, 1);
  });

  test('ignores warnings ob prints beside a saved state it can read', async (t) => {
    const box = new Sandbox(t);
    box.ob({ when: ['sync-status'], stdout: '{"vaultName":"Notes"}', stderr: 'ExperimentalWarning: x\n' });
    const { code, stderr } = await box.entrypoint({ ...ONESHOT, VAULT_NAME: 'Notes' }).done;

    assert.equal(code, 0, stderr);
    assert.deepEqual(box.argvs('sync-setup'), []);
  });

  test('exits non-zero without syncing when setup fails', async (t) => {
    const box = new Sandbox(t);
    box.unconfigured();
    box.ob({ when: ['sync-setup'], exit: 1, stderr: 'Vault not found\n' });
    const { code, stderr } = await box.entrypoint({ VAULT_NAME: 'Typo' }).done;

    assert.equal(code, 1);
    assert.match(stderr, /Vault not found/);
    assert.match(stderr, /sync-setup failed for vault 'Typo'/);
    assert.deepEqual(box.argvs('sync'), []);
  });

  test('applies the settings given in the environment before syncing', async (t) => {
    const box = new Sandbox(t);
    box.configured('Notes');
    const { code, stderr } = await box.entrypoint({
      ...ONESHOT,
      VAULT_NAME: 'Notes',
      DEVICE_NAME: 'my server',
      CONFLICT_STRATEGY: 'conflict',
      EXCLUDED_FOLDERS: 'Big Files,tmp',
      FILE_TYPES: 'image,pdf',
      SYNC_MODE: 'pull-only',
      SYNC_CONFIGS: 'app,hotkey',
      CONFIG_DIR: '.obsidian-server',
    }).done;

    assert.equal(code, 0, stderr);
    assert.deepEqual(box.settings(box.vault), {
      '--device-name': 'my server',
      '--conflict-strategy': 'conflict',
      '--excluded-folders': 'Big Files,tmp',
      '--file-types': 'image,pdf',
      '--mode': 'pull-only',
      '--configs': 'app,hotkey',
      '--config-dir': '.obsidian-server',
    });
    assert.equal(box.calls('sync-config').length, 1);
    assert.equal(box.calls().at(-1).argv[0], 'sync');
  });

  for (const [how, value] of [['unset', undefined], ['empty', '']]) {
    test(`returns ${how} settings to their defaults before syncing`, async (t) => {
      const box = new Sandbox(t);
      box.configured('Notes');
      const { code, stderr } = await box.entrypoint({
        ...ONESHOT,
        VAULT_NAME: 'Notes',
        CONFLICT_STRATEGY: value,
        EXCLUDED_FOLDERS: value,
        FILE_TYPES: value,
        SYNC_MODE: value,
        SYNC_CONFIGS: value,
        CONFIG_DIR: value,
      }).done;

      assert.equal(code, 0, stderr);
      assert.deepEqual(box.settings(box.vault), {
        '--device-name': 'obsidian-docker',
        '--conflict-strategy': 'merge',
        '--excluded-folders': '',
        '--file-types': '',
        '--mode': 'bidirectional',
        '--configs': '',
        '--config-dir': '.obsidian',
      });
      assert.equal(box.calls().at(-1).argv[0], 'sync');
    });
  }

  test('exits non-zero without syncing when ob rejects a changed config directory', async (t) => {
    const box = new Sandbox(t);
    box.ob({ when: ['sync-status'], stdout: JSON.stringify({ vaultName: 'Notes', configDir: '.obsidian' }) });
    box.ob({ when: ['sync-config', 'config'], exit: 1, stderr: 'Invalid config directory: "config"\n' });
    const { code, stderr } = await box.entrypoint({ VAULT_NAME: 'Notes', SYNC_CONFIGS: 'app', CONFIG_DIR: 'config' }).done;

    assert.equal(code, 1);
    assert.equal(stderr.match(/Invalid config directory: "config"/g)?.length, 1, stderr);
    assert.match(stderr, /ERROR: .*settings for vault 'Notes'/);
    assert.deepEqual(box.argvs('sync'), []);
  });

  for (const [how, env] of [
    ['continuous', {}],
    ['one-shot', ONESHOT],
  ]) {
    test(`exits non-zero without syncing when ob rejects a setting, ${how}`, async (t) => {
      const box = new Sandbox(t);
      box.configured('My Notes');
      box.ob({ when: ['sync-config', 'pull_only'], exit: 1, stderr: 'Invalid sync mode: pull_only\n' });
      const { code, stderr } = await box.entrypoint({ ...env, VAULT_NAME: 'My Notes', SYNC_MODE: 'pull_only' }).done;

      assert.equal(code, 1);
      assert.match(stderr, /Invalid sync mode: pull_only/);
      assert.match(stderr, /ERROR: .*settings for vault 'My Notes'/);
      assert.deepEqual(box.argvs('sync'), []);
    });
  }

  test('without VAULT_NAME, syncs a vault that is already configured', async (t) => {
    const box = new Sandbox(t);
    const { code, stderr } = await box.entrypoint(ONESHOT).done;

    assert.equal(code, 0, stderr);
    assert.deepEqual(box.argvs('sync-setup'), []);
    assert.deepEqual(box.argvs('sync'), [['sync', '--path', box.vault]]);
  });

  test('without VAULT_NAME, asks for it when no vault has been configured', async (t) => {
    const box = new Sandbox(t);
    box.unconfigured();
    const { code, stderr } = await box.entrypoint().done;

    assert.equal(code, 1);
    assert.match(stderr, /No sync configuration found/);
    assert.match(stderr, /ERROR: no vault has been configured .*VAULT_NAME is not set/);
    assert.match(stderr, /Set VAULT_NAME/);
    assert.doesNotMatch(stderr, /could not apply the settings/);
    assert.deepEqual(box.argvs('sync'), []);
  });

  test('without VAULT_NAME, asks for it and the password when the encryption key is missing', async (t) => {
    const box = new Sandbox(t);
    box.ob({ when: ['sync-status'], exit: 2, stderr: 'End-to-end encryption key missing. Run setup again.\n' });
    const { code, stderr } = await box.entrypoint().done;

    assert.equal(code, 1);
    assert.match(stderr, /ERROR: the encryption key .* is missing.*VAULT_NAME is not set/);
    assert.match(stderr, /Set VAULT_NAME .*VAULT_PASSWORD/);
    assert.doesNotMatch(stderr, /no vault has been configured/);
    assert.deepEqual(box.argvs(), [['sync-status', '--path', box.vault, '--json']]);
  });

  test('without VAULT_NAME, a rejected setting is reported against the vault path', async (t) => {
    const box = new Sandbox(t);
    box.ob({ when: ['sync-config'], exit: 1, stderr: 'Invalid conflict strategy: "newest"\n' });
    const { code, stderr } = await box.entrypoint({ CONFLICT_STRATEGY: 'newest' }).done;

    assert.equal(code, 1);
    assert.match(stderr, /Invalid conflict strategy: "newest"/);
    assert.ok(stderr.includes(`could not apply the settings for the vault at ${box.vault}`), stderr);
    assert.doesNotMatch(stderr, /Set VAULT_NAME/);
    assert.deepEqual(box.argvs('sync'), []);
  });

  test('runs ob as PUID:PGID with the token and persistent state path', async (t) => {
    const box = new Sandbox(t);
    box.configured('Notes');
    const { code, stderr } = await box.entrypoint({ ...ONESHOT, VAULT_NAME: 'Notes' }).done;

    assert.equal(code, 0, stderr);
    const [sync] = box.calls('sync');
    assert.equal(sync.user, USER);
    assert.equal(sync.env.OBSIDIAN_AUTH_TOKEN, 'test-token');
    assert.equal(sync.env.XDG_CONFIG_HOME, box.config);
  });

  test('continuous sync replaces the shell and stops cleanly on SIGTERM', async (t) => {
    const box = new Sandbox(t);
    box.configured('Notes');
    const run = box.entrypoint({ VAULT_NAME: 'Notes' });
    await box.until(() => box.calls('sync').length, 'the sync to start');

    const [sync] = box.calls('sync');
    assert.deepEqual(sync.argv, ['sync', '--continuous', '--path', box.vault]);
    assert.equal(sync.pid, run.pid);

    run.kill('SIGTERM');
    assert.equal((await run.done).code, 0);
    assert.deepEqual(box.signals(), [{ signal: 'SIGTERM', pid: sync.pid }]);
  });

  test('exits non-zero when a one-shot sync fails', async (t) => {
    const box = new Sandbox(t);
    box.configured('Notes');
    box.ob({ when: ['sync'], exit: 4 });
    const { code } = await box.entrypoint({ ...ONESHOT, VAULT_NAME: 'Notes' }).done;

    assert.equal(code, 1);
  });

  test('exits non-zero without a token', async (t) => {
    const box = new Sandbox(t);
    const { code, stderr } = await box.entrypoint({ VAULT_NAME: 'Notes', OBSIDIAN_AUTH_TOKEN: undefined }).done;

    assert.equal(code, 1);
    assert.match(stderr, /OBSIDIAN_AUTH_TOKEN is not set/);
    assert.deepEqual(box.calls(), []);
  });
});

describe('entrypoint, multiple vaults', { concurrency: true }, () => {
  const VAULTS = { VAULT_NAME_1: 'My Notes', VAULT_NAME_2: 'Work' };

  test('one-shot sets up only the unconfigured vault and syncs both', async (t) => {
    const box = new Sandbox(t);
    const [notes, work] = [path.join(box.vault, 'My Notes'), path.join(box.vault, 'Work')];
    box.configured('My Notes', notes);
    box.unconfigured(work);
    const { code, stderr } = await box.entrypoint({ ...ONESHOT, ...VAULTS, VAULT_PASSWORD_2: 'secret' }).done;

    assert.equal(code, 0, stderr);
    assert.deepEqual(box.argvs('sync-setup'), [
      ['sync-setup', '--vault', 'Work', '--path', work, '--password', 'secret'],
    ]);
    assert.deepEqual(box.argvs('sync'), [['sync', '--path', notes], ['sync', '--path', work]]);
    assert.equal(box.settings(notes)['--device-name'], 'obsidian-docker');
    assert.equal(box.settings(work)['--device-name'], 'obsidian-docker');
  });

  for (const [how, env] of [['continuous', {}], ['one-shot', ONESHOT]]) {
    test(`names the vault whose saved state cannot be read and syncs none of them, ${how}`, async (t) => {
      const box = new Sandbox(t);
      const work = path.join(box.vault, 'Work');
      box.ob({ when: ['sync-status', work], exit: 1, stderr: 'Status check failed\n' });
      const { code, stderr } = await box.entrypoint({ ...env, ...VAULTS }).done;

      assert.equal(code, 1);
      assert.match(stderr, /ERROR: could not tell whether vault 'Work'/);
      assert.doesNotMatch(stderr, /My Notes/);
      assert.deepEqual(box.argvs().filter((argv) => argv.includes(work)), [['sync-status', '--path', work, '--json']]);
      assert.deepEqual(box.argvs('sync'), []);
    });
  }

  for (const [how, env] of [['continuous', {}], ['one-shot', ONESHOT]]) {
    test(`names the vault whose setting is rejected and syncs none of them, ${how}`, async (t) => {
      const box = new Sandbox(t);
      const work = path.join(box.vault, 'Work');
      box.ob({ when: ['sync-config', work], exit: 1, stderr: 'Invalid sync mode: "pull_only"\n' });
      const { code, stderr } = await box.entrypoint({ ...env, ...VAULTS, SYNC_MODE: 'pull_only' }).done;

      assert.equal(code, 1);
      assert.match(stderr, /Invalid sync mode: "pull_only"/);
      assert.match(stderr, /ERROR: .*settings for vault 'Work'/);
      assert.doesNotMatch(stderr, /My Notes/);
      assert.deepEqual(box.argvs('sync'), []);
    });
  }

  test('warns once that VAULT_NAME is ignored', async (t) => {
    const box = new Sandbox(t);
    const { code, stderr } = await box.entrypoint({ ...ONESHOT, ...VAULTS, VAULT_NAME: 'Old' }).done;

    assert.equal(code, 0, stderr);
    assert.equal(stderr.match(/WARNING: VAULT_NAME is ignored/g)?.length, 1, stderr);
  });

  test('one-shot still syncs the remaining vaults when one fails, then exits non-zero', async (t) => {
    const box = new Sandbox(t);
    const [notes, work] = [path.join(box.vault, 'My Notes'), path.join(box.vault, 'Work')];
    box.ob({ when: ['sync', notes], exit: 1 });
    const { code } = await box.entrypoint({ ...ONESHOT, ...VAULTS }).done;

    assert.equal(code, 1);
    assert.deepEqual(box.argvs('sync'), [['sync', '--path', notes], ['sync', '--path', work]]);
  });
});

describe('entrypoint, secrets from files', { concurrency: true }, () => {
  test('reads the token and vault password from _FILE variables', async (t) => {
    const box = new Sandbox(t);
    box.unconfigured();
    const { code, stderr } = await box.entrypoint({
      ...ONESHOT,
      VAULT_NAME: 'Notes',
      OBSIDIAN_AUTH_TOKEN: undefined,
      OBSIDIAN_AUTH_TOKEN_FILE: box.file('token', 'token-from-file\n'),
      VAULT_PASSWORD_FILE: box.file('password', 'pass word$1\n'),
    }).done;

    assert.equal(code, 0, stderr);
    const [setup] = box.calls('sync-setup');
    assert.deepEqual(setup.argv.slice(-2), ['--password', 'pass word$1']);
    assert.equal(setup.env.OBSIDIAN_AUTH_TOKEN, 'token-from-file');
  });

  test('reads a numbered vault password from its _FILE variable', async (t) => {
    const box = new Sandbox(t);
    box.unconfigured(path.join(box.vault, 'Notes'));
    const { code, stderr } = await box.entrypoint({
      ...ONESHOT,
      VAULT_NAME_1: 'Notes',
      VAULT_PASSWORD_1_FILE: box.file('password', 'from-file\n'),
    }).done;

    assert.equal(code, 0, stderr);
    assert.deepEqual(box.argvs('sync-setup')[0].slice(-2), ['--password', 'from-file']);
  });

  test('reads numbered passwords only for the vaults being set up, not for commands', async (t) => {
    const box = new Sandbox(t);
    const env = { VAULT_NAME_1: 'Notes', VAULT_PASSWORD_1_FILE: path.join(box.dir, 'missing') };

    assert.equal((await box.entrypoint(env, ['ob', 'sync-list-remote']).done).code, 0);
    const { code, stderr } = await box.entrypoint(env).done;
    assert.equal(code, 1);
    assert.match(stderr, /VAULT_PASSWORD_1_FILE points to an unreadable file/);
    assert.deepEqual(box.argvs(), [['sync-list-remote']]);
  });

  for (const [name, vault] of [
    ['OBSIDIAN_AUTH_TOKEN', { VAULT_NAME: 'Notes' }],
    ['VAULT_PASSWORD', { VAULT_NAME: 'Notes' }],
    ['VAULT_PASSWORD_1', { VAULT_NAME_1: 'Notes' }],
  ]) {
    test(`exits non-zero when both ${name} and ${name}_FILE are set`, async (t) => {
      const box = new Sandbox(t);
      const env = { ...vault, [name]: 'direct', [`${name}_FILE`]: box.file('secret', 'from-file') };
      const { code, stderr } = await box.entrypoint(env).done;

      assert.equal(code, 1);
      assert.match(stderr, new RegExp(`both ${name} and ${name}_FILE are set`));
      assert.deepEqual(box.calls(), []);
    });
  }

  test('exits non-zero when a secret file cannot be read', async (t) => {
    const box = new Sandbox(t);
    const missing = path.join(box.dir, 'missing');
    const { code, stderr } = await box.entrypoint({ VAULT_NAME: 'Notes', VAULT_PASSWORD_FILE: missing }).done;

    assert.equal(code, 1);
    assert.ok(stderr.includes(`VAULT_PASSWORD_FILE points to an unreadable file: ${missing}`), stderr);
    assert.deepEqual(box.calls(), []);
  });
});

describe('entrypoint, commands', { concurrency: true }, () => {
  test('passes ob arguments through unchanged and returns its exit code', async (t) => {
    const box = new Sandbox(t);
    box.ob({ when: ['sync-config'], exit: 7 });
    const args = ['sync-config', '--path', 'a b', '--excluded-folders', ''];
    const { code } = await box.entrypoint({ OBSIDIAN_AUTH_TOKEN: undefined }, ['ob', ...args]).done;

    assert.equal(code, 7);
    assert.deepEqual(box.argvs(), [args]);
  });

  test('uses the production home and state paths when nothing overrides them', async (t) => {
    const box = new Sandbox(t);
    // An arbitrary command is run without creating any directories first.
    const env = { RUNTIME_HOME: undefined, XDG_CONFIG_HOME: undefined };
    const run = box.entrypoint(env, ['sh', '-c', 'echo "$XDG_CONFIG_HOME"']);

    assert.equal((await run.done).stdout, '/data/config\n');
    assert.deepEqual(box.privilegeDrops(), [`${USER} /run/obsidian-home`]);
  });
});
