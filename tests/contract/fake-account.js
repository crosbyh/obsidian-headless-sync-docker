'use strict';
// Loaded into the real `ob` with NODE_OPTIONS=--require. Replaces the network
// with a fake Obsidian account, so nothing is ever sent, and the terminal with
// a user who answers each prompt. Requests are logged to REQUEST_LOG as JSON
// lines: [path, token or email].
//
// ACCOUNT is JSON: { valid: [tokens], password, token } where `token` is given
// to whoever signs in with `password`.
const fs = require('node:fs');

const { ACCOUNT, REQUEST_LOG } = process.env;
const account = JSON.parse(ACCOUNT);
const user = { name: 'Me', email: 'me@example.invalid' };

globalThis.fetch = async (url, { method, body } = {}) => {
  const { pathname } = new URL(url);
  if (method === 'OPTIONS') return new Response();
  const sent = JSON.parse(body);
  fs.appendFileSync(REQUEST_LOG, JSON.stringify([pathname, sent.token ?? sent.email]) + '\n');
  switch (pathname) {
    case '/user/info':
      return Response.json(account.valid.includes(sent.token) ? user : { error: 'Not logged in' });
    case '/user/signout':
      return Response.json({});
    case '/user/signin':
      return Response.json(sent.password === account.password ? { ...user, token: account.token } : { error: 'Login failed' });
    default:
      throw new Error(`unexpected request: ${url}`);
  }
};

// Each prompt adds a data listener and removes it once it has its answer.
const answers = [user.email, 'right'];
const stdin = new (require('node:events'))();
Object.assign(stdin, { isTTY: true, setRawMode() {}, resume() {}, pause() {} });
stdin.on('newListener', (event) => {
  if (event !== 'data') return;
  setImmediate(() => {
    stdin.emit('data', answers.shift());
    stdin.emit('data', '\r');
  });
});
Object.defineProperty(process, 'stdin', { value: stdin });
