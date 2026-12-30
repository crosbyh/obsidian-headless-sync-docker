'use strict';
// How the container reacts to stop signals and to its sync processes exiting.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Sandbox } = require('./harness.js');

const ONESHOT = { SYNC_ONESHOT: 'true' };
const SINGLE = { VAULT_NAME: 'Work' };
const VAULTS = { VAULT_NAME_1: 'My Notes', VAULT_NAME_2: 'Work', VAULT_NAME_3: 'Archive' };
const COUNT = Object.keys(VAULTS).length;

// Reacting takes milliseconds. This leaves room for a slow machine, and is
// still less than the 5 seconds between the checks startup used to make.
const PROMPTLY_MS = 3000;

// Times `run` from when `trigger` is done to its exit. Startup is not included:
// it runs node many times, which is slow on a busy machine.
async function promptly(run, trigger) {
  await trigger();
  const start = performance.now();
  const result = await run.done;
  const ms = performance.now() - start;
  assert.ok(ms < PROMPTLY_MS, `took ${Math.round(ms)} ms`);
  return result;
}

async function running(box, env) {
  const run = box.entrypoint(env);
  await box.until(() => box.calls('sync').length === COUNT, 'every sync to start');
  return run;
}

const pids = (entries) => entries.map(({ pid }) => pid).sort();

describe('stopping continuous syncs', { concurrency: 4 }, () => {
  test('runs one process per vault', async (t) => {
    const box = new Sandbox(t);
    await running(box, VAULTS);
    // Started in the background, so in any order.
    assert.deepEqual(box.argvs('sync').sort(), ['Archive', 'My Notes', 'Work'].map(
      (name) => ['sync', '--continuous', '--path', path.join(box.vault, name)],
    ));
  });

  for (const signal of ['SIGTERM', 'SIGINT']) {
    test(`${signal} stops every vault at once and exits 0`, async (t) => {
      const box = new Sandbox(t);
      const run = await running(box, VAULTS);
      const { code, stderr } = await promptly(run, () => run.kill(signal));

      assert.equal(code, 0, stderr);
      assert.deepEqual(pids(box.signals()), pids(box.calls('sync')));
      assert.deepEqual(box.processes(), []);
    });
  }

  test('waits for syncs to finish, even if signalled again', async (t) => {
    const box = new Sandbox(t);
    box.ob({ when: ['sync', '--continuous'], runs: true, stopsAfter: 700 });
    const run = await running(box, VAULTS);
    run.kill('SIGTERM');
    await box.until(() => box.signals().length === COUNT, 'every sync to be signalled');
    run.kill('SIGTERM');
    run.kill('SIGINT');

    assert.equal((await run.done).code, 0);
    assert.deepEqual(box.stopped().sort(), pids(box.calls('sync')));
    assert.deepEqual(box.processes(), []);
  });

  for (const name of Object.values(VAULTS)) {
    test(`a signal just as the sync of ${name} starts leaves none running`, async (t) => {
      // Repeated, because what the signal interrupts differs each time.
      for (let i = 0; i < 8; i++) {
        const box = new Sandbox(t);
        box.signalAtStart(`ob sync --continuous --path ${path.join(box.vault, name)}`, 'TERM');
        const run = box.entrypoint(VAULTS);
        const { code, stderr } = await promptly(run, () => box.until(() => box.signalSent(), 'the signal'));

        assert.equal(code, 0, stderr);
        assert.deepEqual(box.processes(), []);
      }
    });
  }
});

describe('stopping during setup', { concurrency: 4 }, () => {
  for (const [how, env, code] of [
    ['multiple vaults', VAULTS, 0],
    ['a single vault', SINGLE, 0],
    ['one-shot', { ...ONESHOT, ...VAULTS }, 143],
  ]) {
    for (const command of ['sync-setup', 'sync-config']) {
      test(`stops ${command} and starts no sync, ${how}`, async (t) => {
        const box = new Sandbox(t);
        box.ob({ when: ['sync-status'], exit: 3 });
        box.ob({ when: [command], runs: true, stopsAfter: 100 });
        const run = box.entrypoint(env);
        await box.until(() => box.calls(command).length, `${command} to start`);
        const result = await promptly(run, () => run.kill('SIGTERM'));

        assert.equal(result.code, code, result.stderr);
        assert.doesNotMatch(result.stderr, /ERROR/);
        assert.deepEqual(box.stopped(), pids(box.calls(command)));
        assert.deepEqual(box.argvs('sync'), []);
        assert.deepEqual(box.processes(), []);
      });
    }
  }

  test('setup keeps standard input, to prompt for a password', async (t) => {
    const box = new Sandbox(t);
    box.unconfigured();
    box.stdin = box.file('stdin', '');
    const { code, stderr } = await box.entrypoint({ ...ONESHOT, ...SINGLE }).done;

    assert.equal(code, 0, stderr);
    assert.equal(box.calls('sync-setup')[0].stdin, box.stdin);
  });
});

describe('a continuous sync that exits', { concurrency: 4 }, () => {
  test('stops the other vaults at once, waits for them, and exits non-zero', async (t) => {
    const box = new Sandbox(t);
    box.ob({ when: ['sync', '--continuous'], runs: true, stopsAfter: 300 });
    const run = await running(box, VAULTS);
    const [victim, ...others] = box.calls('sync');
    const { code } = await promptly(run, () => process.kill(victim.pid, 'SIGKILL'));

    assert.equal(code, 1);
    assert.deepEqual(box.stopped().sort(), pids(others));
    assert.deepEqual(box.processes(), []);
  });

  // As PID 1 the entrypoint inherits orphans, and gets SIGCHLD when they exit.
  test('is not confused with another process exiting', async (t) => {
    const box = new Sandbox(t);
    const run = await running(box, VAULTS);
    run.kill('SIGCHLD');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(run.stderr, '');
    assert.deepEqual(box.signals(), []);

    run.kill('SIGTERM');
    assert.equal((await run.done).code, 0);
  });

  for (const exit of [0, 1]) {
    for (const name of ['My Notes', 'Archive']) {
      test(`is a failure with status ${exit} right after starting, ${name}`, async (t) => {
        const box = new Sandbox(t);
        const vault = path.join(box.vault, name);
        box.ob({ when: ['sync', vault], exit });
        const run = box.entrypoint(VAULTS);
        const { code, stderr } = await promptly(run, () => box.until(() => box.argvs('sync').some((argv) => argv.includes(vault)), 'the sync to exit'));

        assert.equal(code, 1);
        assert.match(stderr, /ERROR: a sync process exited/);
        assert.deepEqual(box.processes(), []);
      });
    }
  }
});

describe('stopping a one-shot run', { concurrency: 4 }, () => {
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
    test(`${signal} stops the current sync, skips the rest and exits ${code}`, async (t) => {
      const box = new Sandbox(t);
      box.ob({ when: ['sync'], runs: true, stopsAfter: 300 });
      const run = box.entrypoint({ ...ONESHOT, ...VAULTS });
      await box.until(() => box.calls('sync').length, 'the first sync to start');
      const result = await promptly(run, () => run.kill(signal));

      assert.equal(result.code, code, result.stderr);
      assert.deepEqual(box.argvs('sync'), [['sync', '--path', path.join(box.vault, 'My Notes')]]);
      assert.deepEqual(box.stopped(), pids(box.calls('sync')));
      assert.deepEqual(box.processes(), []);
    });
  }
});
