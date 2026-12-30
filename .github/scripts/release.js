'use strict';
// Decides which obsidian-headless version to build and which image tags to
// publish. Reads `git tag` output on stdin and prints GitHub step outputs.
//
//   git tag | node release.js plan    what this workflow run builds and publishes
//     VERSION            version asked for, or empty for the newest one released
//     GITHUB_EVENT_NAME, GITHUB_SHA   set by GitHub
//   git tag | node release.js check   whether npm has a version not released yet
//     VERSION            the version npm calls latest
const fs = require('node:fs');

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const isVersion = (text) => VERSION.test(text);

function compare(a, b) {
  const [x, y] = [a, b].map((version) => version.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// The newest version released: the highest vX.Y.Z git tag, if there is one.
const newestOf = (versions) => [...versions].sort(compare).at(-1);
const seriesOf = (version) => version.split('.').slice(0, 2).join('.');

// The tags that name `version`, given every version released so far. A tag
// shared between versions stays with the newest one it covers.
function versionTags(version, released) {
  const isNewestOf = (others) => others.every((other) => compare(version, other) >= 0);
  const series = seriesOf(version);
  return [
    ...(isNewestOf(released) ? ['latest'] : []),
    version,
    ...(isNewestOf(released.filter((other) => seriesOf(other) === series)) ? [series] : []),
  ];
}

function plan(released, { VERSION: requested, GITHUB_EVENT_NAME: event, GITHUB_SHA: sha }) {
  if (requested) {
    requireVersion(requested);
    return { version: requested, publish: true, tags: versionTags(requested, released) };
  }
  const newest = newestOf(released);
  // With nothing released yet, build whatever npm calls latest.
  const version = newest ?? 'latest';
  if (event === 'pull_request') return { version, publish: false, tags: [] };
  // A version tag means that version with the newest scripts, so it moves too.
  const tags = newest ? versionTags(newest, released) : ['latest'];
  return { version, publish: true, tags: [...tags, `sha-${sha.slice(0, 7)}`] };
}

function check(released, { VERSION: npmVersion }) {
  requireVersion(npmVersion);
  const newest = newestOf(released);
  const isNew = !newest || compare(npmVersion, newest) > 0;
  return { newest_tag: newest ?? '', new_version: isNew ? npmVersion : '' };
}

function requireVersion(text = '') {
  if (isVersion(text)) return;
  console.error(`::error::${JSON.stringify(text)} is not a version like 1.2.3`);
  process.exit(1);
}

const command = { plan, check }[process.argv[2]];
if (!command) {
  console.error('usage: git tag | node release.js plan|check');
  process.exit(2);
}

const released = fs.readFileSync(0, 'utf8').split('\n')
  .filter((tag) => tag.startsWith('v') && isVersion(tag.slice(1)))
  .map((tag) => tag.slice(1));

for (const [name, value] of Object.entries(command(released, process.env))) {
  // Tags are written as docker/metadata-action rules, one per line.
  const text = Array.isArray(value)
    ? `${name}<<END\n${value.map((tag) => `type=raw,value=${tag}\n`).join('')}END`
    : `${name}=${value}`;
  console.log(text);
}
