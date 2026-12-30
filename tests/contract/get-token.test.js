'use strict';
// Runs the real get-token against the real `ob login` named by REAL_OB, with
// the network replaced by a fake account. See tests/README.md.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Sandbox } = require('../harness.js');

const { REAL_OB } = process.env; // ob.test.js checks that it is usable
const skip = REAL_OB === undefined && 'REAL_OB is not set to the path of an installed ob';

async function getToken(t, env, { valid = [], password = 'right' } = {}) {
  const box = new Sandbox(t);
  box.savedToken('saved-token');
  const log = path.join(box.dir, 'requests.log');
  const { code, stdout, stderr } = await box.entrypoint({
    REAL_OB,
    REQUEST_LOG: log,
    NODE_OPTIONS: `--require=${path.join(__dirname, 'fake-account.js')}`,
    ACCOUNT: JSON.stringify({ valid, password, token: 'new-token' }),
    ...env,
  }, ['get-token']).done;
  const requests = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  return { box, code, stdout, stderr, requests };
}

describe('get-token with the real ob', { skip, concurrency: true }, () => {
  for (const [how, env, account] of [
    ['a valid token set', { OBSIDIAN_AUTH_TOKEN: 'env-token' }, { valid: ['env-token'] }],
    ['an expired token set', { OBSIDIAN_AUTH_TOKEN: 'env-token' }, {}],
    ['a valid token saved', { OBSIDIAN_AUTH_TOKEN: undefined }, { valid: ['saved-token'] }],
    ['an expired token saved', { OBSIDIAN_AUTH_TOKEN: undefined }, {}],
  ]) {
    test(`prompts, then prints and saves the new token, with ${how}`, async (t) => {
      const { box, code, stdout, stderr, requests } = await getToken(t, env, account);

      assert.equal(code, 0, stderr);
      assert.match(stdout, /^ {2}OBSIDIAN_AUTH_TOKEN=new-token$/m);
      assert.equal(box.savedToken(), 'new-token');
      // In particular, the old token is not signed out.
      assert.deepEqual(requests, [['/user/signin', 'me@example.invalid']]);
    });
  }

  test('a failed login prints no token, and neither deletes nor signs out the saved one', async (t) => {
    const { box, code, stdout, stderr, requests } = await getToken(t, { OBSIDIAN_AUTH_TOKEN: undefined }, { password: 'other' });

    assert.equal(code, 2);
    assert.match(stderr, /Login failed/);
    assert.doesNotMatch(stdout + stderr, /(saved|new)-token/);
    assert.equal(box.savedToken(), 'saved-token');
    assert.deepEqual(requests, [['/user/signin', 'me@example.invalid']]);
  });
});
