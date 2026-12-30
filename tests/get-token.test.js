'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Sandbox, USER } = require('./harness.js');

const getToken = (box, env) => box.entrypoint(env, ['get-token']).done;
const loggedOut = { OBSIDIAN_AUTH_TOKEN: undefined };

// No copy of ob's state, which may hold a token, is left behind.
const assertTidy = (box) => assert.deepEqual(fs.readdirSync(box.config), ['obsidian-headless']);

describe('get-token', { concurrency: true }, () => {
  test('logs in as PUID:PGID, then prints and saves the new token', async (t) => {
    const box = new Sandbox(t);
    box.ob({ when: ['login'], token: 'new-token' });
    const { code, stdout, stderr } = await getToken(box, loggedOut);

    assert.equal(code, 0, stderr);
    assert.match(stdout, /^ {2}OBSIDIAN_AUTH_TOKEN=new-token$/m);
    assert.deepEqual(box.argvs(), [['login']]);
    assert.equal(box.calls('login')[0].user, USER);
    assert.equal(box.savedToken(), 'new-token');
    assertTidy(box);
  });

  for (const [how, env] of [
    ['OBSIDIAN_AUTH_TOKEN set', () => ({ OBSIDIAN_AUTH_TOKEN: 'old-token' })],
    ['a readable OBSIDIAN_AUTH_TOKEN_FILE', (box) => ({ ...loggedOut, OBSIDIAN_AUTH_TOKEN_FILE: box.file('token', 'old-token\n') })],
    ['a missing OBSIDIAN_AUTH_TOKEN_FILE', (box) => ({ ...loggedOut, OBSIDIAN_AUTH_TOKEN_FILE: path.join(box.dir, 'missing') })],
    ['an unreadable OBSIDIAN_AUTH_TOKEN_FILE', (box) => {
      const file = box.file('token', 'old-token\n');
      fs.chmodSync(file, 0);
      return { ...loggedOut, OBSIDIAN_AUTH_TOKEN_FILE: file };
    }],
    ['a missing VAULT_PASSWORD_FILE', (box) => ({ ...loggedOut, VAULT_PASSWORD_FILE: path.join(box.dir, 'missing') })],
    ['a token already saved', (box) => {
      box.savedToken('old-token');
      return loggedOut;
    }],
  ]) {
    test(`prints a new token with ${how}`, async (t) => {
      const box = new Sandbox(t);
      box.ob({ when: ['login'], token: 'new-token' });
      const { code, stdout, stderr } = await getToken(box, env(box));

      assert.equal(code, 0, stderr);
      assert.match(stdout, /^ {2}OBSIDIAN_AUTH_TOKEN=new-token$/m);
      assert.doesNotMatch(stdout + stderr, /old-token/);
      assert.equal(box.savedToken(), 'new-token');
      assertTidy(box);
    });
  }

  for (const [how, login, message] of [
    ['fails', { exit: 2, stderr: 'Login failed: wrong password\n' }, /Login failed: wrong password/],
    ['succeeds without saving a token', {}, /ERROR: .*saved no token/],
  ]) {
    test(`prints no token and keeps the saved one when the login ${how}`, async (t) => {
      const box = new Sandbox(t);
      box.savedToken('old-token');
      box.ob({ when: ['login'], ...login });
      const { code, stdout, stderr } = await getToken(box);

      assert.notEqual(code, 0);
      assert.match(stderr, message);
      assert.doesNotMatch(stdout + stderr, /old-token|test-token|OBSIDIAN_AUTH_TOKEN/);
      assert.equal(box.savedToken(), 'old-token');
      assertTidy(box);
    });
  }

  test('stopping it during the login keeps the saved token', async (t) => {
    const box = new Sandbox(t);
    box.savedToken('old-token');
    box.ob({ when: ['login'], runs: true });
    const run = box.entrypoint(undefined, ['get-token']);
    await box.until(() => box.calls('login').length, 'the login to start');

    // As when the terminal's whole foreground process group is signalled.
    run.kill('SIGTERM');
    process.kill(box.calls('login')[0].pid, 'SIGTERM');
    const { code, stdout } = await run.done;

    assert.equal(code, 143);
    assert.doesNotMatch(stdout, /token$/m);
    assert.equal(box.savedToken(), 'old-token');
    assertTidy(box);
  });
});
