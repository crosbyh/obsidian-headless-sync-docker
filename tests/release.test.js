'use strict';
// Which obsidian-headless version CI builds, and which image tags it publishes.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', '.github', 'scripts', 'release.js');
const SHA = '9e608b4c0ffee0123456789abcdef0123456789a';

// `gitTags` is what `git tag` lists. Returns the step outputs the script
// prints, in GitHub's format: name=value, or name<<END for several lines.
function release(args, gitTags, env = {}) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], {
    input: gitTags.map((tag) => `${tag}\n`).join(''),
    encoding: 'utf8',
    env,
  });
  const outputs = {};
  const lines = stdout.split('\n');
  while (lines.length) {
    const [, name, operator, value] = lines.shift().match(/^(\w+)(=|<<)(.*)$/) ?? [];
    if (operator === '=') outputs[name] = value;
    if (operator === '<<') outputs[name] = lines.splice(0, lines.indexOf(value));
  }
  return { status, stderr, stdout, outputs };
}

function plan({ event, version = '', gitTags }) {
  const { status, stderr, outputs } = release(['plan'], gitTags, {
    GITHUB_EVENT_NAME: event,
    GITHUB_SHA: SHA,
    VERSION: version,
  });
  assert.equal(status, 0, stderr);
  return outputs;
}

describe('build plan', () => {
  test('a push to main rebuilds the newest version and moves its tags, but no older version tag', () => {
    assert.deepEqual(plan({ event: 'push', gitTags: ['v0.0.14', 'v0.1.0', 'v0.1.2', 'v0.1.1'] }), {
      version: '0.1.2',
      publish: 'true',
      tags: ['latest', '0.1.2', '0.1', 'sha-9e608b4'].map((tag) => `type=raw,value=${tag}`),
    });
  });

  test('a pull request builds the newest version and publishes nothing', () => {
    assert.deepEqual(plan({ event: 'pull_request', gitTags: ['v0.0.13', 'v0.0.14'] }), {
      version: '0.0.14',
      publish: 'false',
      tags: [],
    });
  });

  test('0.0.10 is newer than 0.0.9', () => {
    assert.equal(plan({ event: 'push', gitTags: ['v0.0.10', 'v0.0.9'] }).version, '0.0.10');
  });

  test('git tags that are not versions are ignored', () => {
    const gitTags = ['v0.0.14', 'v9', 'v1.0.0-beta.1', '9.9.9', 'nightly', 'v1.2.3.4'];
    assert.equal(plan({ event: 'push', gitTags }).version, '0.0.14');
  });

  // The version check calls the publish workflow, which then sees the event
  // that started the check: schedule, or workflow_dispatch when run by hand.
  for (const { name, event, version, gitTags, expected } of [
    {
      name: 'a version-check build of a new version moves every tag',
      event: 'schedule',
      version: '0.0.15',
      gitTags: ['v0.0.13', 'v0.0.14'],
      expected: ['latest', '0.0.15', '0.0'],
    },
    {
      name: 'a version-check build that starts a new series',
      event: 'schedule',
      version: '0.1.0',
      gitTags: ['v0.0.14'],
      expected: ['latest', '0.1.0', '0.1'],
    },
    {
      name: 'a manual build of the newest version moves every tag',
      event: 'workflow_dispatch',
      version: '0.0.14',
      gitTags: ['v0.0.13', 'v0.0.14'],
      expected: ['latest', '0.0.14', '0.0'],
    },
    {
      name: 'a manual build of an older version publishes only that version',
      event: 'workflow_dispatch',
      version: '0.0.9',
      gitTags: ['v0.0.9', 'v0.0.10'],
      expected: ['0.0.9'],
    },
    {
      name: 'a manual build of the newest patch in an older series moves that series only',
      event: 'workflow_dispatch',
      version: '0.0.14',
      gitTags: ['v0.0.13', 'v0.0.14', 'v0.1.0'],
      expected: ['0.0.14', '0.0'],
    },
    {
      name: 'the first version of a repo with no version tags moves every tag',
      event: 'schedule',
      version: '0.0.14',
      gitTags: [],
      expected: ['latest', '0.0.14', '0.0'],
    },
  ]) {
    test(name, () => {
      assert.deepEqual(plan({ event, version, gitTags }), {
        version,
        publish: 'true',
        tags: expected.map((tag) => `type=raw,value=${tag}`),
      });
    });
  }

  test('a push to main of a repo with no version tags builds what npm calls latest', () => {
    assert.deepEqual(plan({ event: 'push', gitTags: [] }), {
      version: 'latest',
      publish: 'true',
      tags: ['type=raw,value=latest', 'type=raw,value=sha-9e608b4'],
    });
  });

  for (const version of ['v0.0.14', 'latest', '0.0', '1.0.0-beta.1', '0.0.14\ntags=x']) {
    test(`refuses to build ${JSON.stringify(version)}, which is not a version`, () => {
      const { status, stdout, stderr } = release(['plan'], ['v0.0.14'], {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_SHA: SHA,
        VERSION: version,
      });
      assert.equal(status, 1);
      assert.equal(stdout, '');
      assert.match(stderr, /is not a version like 1\.2\.3/);
    });
  }
});

describe('version check', () => {
  for (const { name, npm, gitTags, newest, build } of [
    { name: 'builds a version newer than every tag', npm: '0.0.10', gitTags: ['v0.0.9'], newest: '0.0.9', build: '0.0.10' },
    { name: 'builds nothing when the newest tag is the npm version', npm: '0.0.10', gitTags: ['v0.0.10', 'v0.0.9'], newest: '0.0.10', build: '' },
    { name: 'builds nothing when npm has gone back to an older version', npm: '0.0.9', gitTags: ['v0.0.10', 'v0.0.9'], newest: '0.0.10', build: '' },
    { name: 'builds the npm version when there are no version tags', npm: '0.0.14', gitTags: [], newest: '', build: '0.0.14' },
  ]) {
    test(name, () => {
      const { status, stderr, outputs } = release(['check'], gitTags, { VERSION: npm });
      assert.equal(status, 0, stderr);
      assert.deepEqual(outputs, { newest_tag: newest, new_version: build });
    });
  }

  test('fails when npm gives no version', () => {
    const { status, stdout, stderr } = release(['check'], ['v0.0.14'], { VERSION: '' });
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /is not a version like 1\.2\.3/);
  });
});
