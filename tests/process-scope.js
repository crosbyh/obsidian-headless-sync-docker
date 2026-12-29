'use strict';
const fs = require('node:fs');

// Every process a sandbox starts inherits SANDBOX=<dir>, which identifies it
// even after its parent has gone. Zombies have an empty environ: not matched.
function inSandbox(pid, dir) {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`SANDBOX=${dir}`);
  } catch {
    return false; // exited, or owned by someone else
  }
}

// Processes started by the sandbox that are still running: [{ pid, command }].
function sandboxProcesses(dir) {
  return fs
    .readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid && inSandbox(name, dir))
    .map((name) => {
      let command = '';
      try {
        command = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ').trim();
      } catch {}
      return { pid: Number(name), command };
    });
}

module.exports = { inSandbox, sandboxProcesses };
