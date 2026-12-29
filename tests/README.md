# Startup tests

```bash
node --test tests/*.test.js
```

The tests run `entrypoint.sh` and `healthcheck.sh` as real processes and check what is visible from outside: the `ob` commands issued, output, exit codes and which processes survive. They need Linux and Node 22+, nothing else. With `busybox` installed they use its shell and utilities, as the image does; without it they warn and use the system `sh`. Set `REQUIRE_BUSYBOX=1` (as CI does) to fail instead.

CI runs them in the Dockerfile's base image before anything is built or pushed.

## Adding a test

```js
test('exits non-zero when setup fails', async (t) => {
  const box = new Sandbox(t); // temp directories, stubs on PATH, cleaned up with the test
  box.unconfigured();         // `ob sync-status` fails for the vault path
  box.ob({ when: ['sync-setup'], exit: 1, stderr: 'Vault not found\n' });

  const { code, stderr } = await box.entrypoint({ VAULT_NAME: 'Typo' }).done;

  assert.equal(code, 1);
  assert.deepEqual(box.argvs('sync'), []);
});
```

- `box.ob({ when, stdout, stderr, exit })` sets the result of `ob` calls whose arguments include every word in `when`. The first matching rule wins. Declare rules before starting the script. Without a rule `ob` succeeds, and `ob sync --continuous` runs until SIGTERM or SIGINT.
- `box.entrypoint(env, args)` and `box.healthcheck(env)` return at once with `pid`, `kill(signal)` and a `done` promise. The host environment is not inherited; pass `undefined` to unset a default.
- `box.argvs('sync-config')` lists calls with argument boundaries intact. `box.calls()` adds the environment, user and pid. `box.settings(vaultPath)` merges `sync-config` options, however many calls carried them.
- `box.signals()` lists signals the syncs received, and `box.processes()` lists anything still running.

The healthcheck's `pgrep` only sees processes from its own sandbox, so an `ob sync` running on your machine does not affect the results.

`RUNTIME_HOME` replaces `/run/obsidian-home` in both scripts, because a normal user cannot write to `/run`. It exists for these tests and is not a user setting.
