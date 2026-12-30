# Startup tests

```bash
node --test tests/*.test.js tests/contract/*.test.js
```

The tests run `entrypoint.sh`, `healthcheck.sh` and `get-token.sh` as real processes and check what is visible from outside: the `ob` commands issued, output, exit codes and which processes survive. They need Linux, Node 22+ and `pgrep`. BusyBox provides `pgrep` on Alpine but not on Debian or Ubuntu, where it comes from the `procps` package. With `busybox` installed they use its shell and utilities, as the image does; without it they warn and use the system `sh`. Set `REQUIRE_BUSYBOX=1` (as CI does) to fail instead.

CI runs them in the Dockerfile's base image before anything is built or pushed.

They run the scripts in this repo. With `INSTALLED_BIN=/usr/local/bin` they run `docker-entrypoint`, `healthcheck` and `get-token` from that directory instead, directly rather than through `sh`. CI does this in the image it has just built, before pushing it, to prove that everything the scripts need was installed and is readable by a non-root user.

`release.test.js` runs `.github/scripts/release.js`, which both workflows use to decide the `obsidian-headless` version to build and the image tags to publish. It passes the list of git tags on standard input, so it needs no repository.

## Contract tests

`tests/contract` runs the entrypoint with a real `ob`, to check what a stub cannot show: which values reset a setting, and which server files a changed setting queues for download. It works offline from a handmade `config.json` and a seeded `state.db`; only `ob sync` and `ob sync-setup` are stubbed. It needs Node 22.13+ and the absolute path of an installed `ob`, and is skipped without one:

```bash
npm install --prefix /tmp/ob obsidian-headless@0.0.14
REAL_OB=/tmp/ob/node_modules/.bin/ob node --test tests/contract/*.test.js
```

CI runs them in the image it has just built, before pushing it, so a new `ob` version that behaves differently is not published. It also runs `get-token` with the real `ob login`. `fake-account.js` replaces the network inside `ob`, so nothing is sent to Obsidian.

A `REAL_OB` that does not exist or is a relative path is an error, not a skip.

## Compose tests

`tests/compose` checks what `docker compose config` says the container gets from `.env`, and that settings left out keep their defaults. It needs `docker compose` but no running daemon, so CI runs it on the host rather than in the image:

```bash
node --test tests/compose/*.test.js
```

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

- `box.ob({ when, stdout, stderr, exit })` sets the result of `ob` calls whose arguments include every word in `when`. The first matching rule wins. Declare rules before starting the script. Without a rule `ob` succeeds, `ob sync-status --json` reports some other vault, and `ob sync --continuous` runs until SIGTERM or SIGINT. A rule with `runs: true` makes any call do that, then take `stopsAfter` ms to finish and end with `exit`; `box.stopped()` lists the calls that got that far. A rule with `waitsFor: file` holds the call until the test creates that file. A `login` rule with `token` saves that token, unless there is already one, as the real `ob` does; `box.savedToken()` reads it.
- `box.signalAtStart(text, 'TERM')` signals the entrypoint the moment it starts a command containing `text`. Set `box.stdin` to a file to use it as standard input.
- `box.entrypoint(env, ['get-token'])` runs the helper. `box.entrypoint(env, args)` and `box.healthcheck(env)` return at once with `pid`, `kill(signal)` and a `done` promise. The host environment is not inherited; pass `undefined` to unset a default.
- `box.argvs('sync-config')` lists calls with argument boundaries intact. `box.calls()` adds the environment, user, standard input and pid. `box.settings(vaultPath)` merges `sync-config` options, however many calls carried them.
- `box.startSync(vaultPath)` starts a continuous sync without the entrypoint, for the healthcheck to find, and `box.startOb(argv)` starts any other `ob` command. Await them: they resolve once the command is running.
- `box.savedConfig(vaultId, content)` writes the `config.json` that `ob` keeps for a vault. The stub does not read it, but startup checks it when `ob` reports no configuration.
- `box.signals()` lists signals running `ob` calls received, and `box.processes()` lists anything still running.

The healthcheck's `pgrep` only sees processes from its own sandbox, so an `ob sync` running on your machine does not affect the results.

`RUNTIME_HOME` replaces `/run/obsidian-home` in both scripts, because a normal user cannot write to `/run`. It exists for these tests and is not a user setting.
