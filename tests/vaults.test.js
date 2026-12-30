'use strict';
// Startup and the healthcheck must work out the same vaults from one environment.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Sandbox } = require('./harness.js');

describe('startup syncs and the healthcheck checks the same vault paths', { concurrency: true }, () => {
  // `paths` are relative to VAULT_PATH.
  for (const { name, env, paths } of [
    { name: 'a single vault', env: { VAULT_NAME: 'My Notes' }, paths: [''] },
    { name: 'a vault that is already set up, without VAULT_NAME', env: {}, paths: [''] },
    {
      name: 'numbered vaults, with spaces in their names',
      env: { VAULT_NAME_1: 'Work', VAULT_NAME_2: 'My  Family Notes ' },
      paths: ['/Work', '/My  Family Notes '],
    },
    {
      name: 'numbered vaults up to the first gap',
      env: { VAULT_NAME_1: 'One', VAULT_NAME_2: 'Two', VAULT_NAME_4: 'Four' },
      paths: ['/One', '/Two'],
    },
    {
      name: 'an empty number as a gap',
      env: { VAULT_NAME_1: 'One', VAULT_NAME_2: '', VAULT_NAME_3: 'Three' },
      paths: ['/One'],
    },
    {
      name: 'a single vault when numbering does not start at 1',
      env: { VAULT_NAME: 'Notes', VAULT_NAME_2: 'Two' },
      paths: [''],
    },
    {
      name: 'only the numbered vaults when VAULT_NAME is set too',
      env: { VAULT_NAME: 'Ignored', VAULT_NAME_1: 'One' },
      paths: ['/One'],
    },
    {
      name: 'ten numbered vaults, in number order',
      env: Object.fromEntries([...'abcdefghij'].map((vault, i) => [`VAULT_NAME_${i + 1}`, vault])),
      paths: [...'abcdefghij'].map((vault) => `/${vault}`),
    },
  ]) {
    test(name, async (t) => {
      const box = new Sandbox(t);
      const vaultPath = `${box.dir}/all vaults`;
      const expected = paths.map((relative) => vaultPath + relative);
      box.entrypoint({ ...env, VAULT_PATH: vaultPath });
      await box.until(() => box.calls('sync').length === expected.length, 'every sync to start');
      // Started in the background, so in any order.
      assert.deepEqual(
        box.argvs('sync').sort(),
        expected.map((path) => ['sync', '--continuous', '--path', path]).sort(),
      );

      const before = box.calls().length;
      const { code, stdout } = await box.healthcheck({ ...env, VAULT_PATH: vaultPath }).done;

      assert.equal(code, 0, stdout);
      assert.deepEqual(
        box.argvs().slice(before),
        expected.map((path) => ['sync-status', '--path', path]),
      );
    });
  }
});
