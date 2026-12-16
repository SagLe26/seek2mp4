'use strict';
const fs = require('node:fs');

const [pidStr = '', userDataDir = '', cfgPath = '', tmpDir = '', cacheLockPath = '', cacheLockToken = ''] = process.argv.slice(2);
const targetPid = Number(pidStr) || 0;

function pidAlive(pid) {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const waitDeadline = Date.now() + 10_000;
  while (targetPid > 0 && pidAlive(targetPid) && Date.now() < waitDeadline) {
    await sleep(25);
  }

  if (cfgPath) {
    try { fs.rmSync(cfgPath, { force: true }); } catch {}
  }

  if (userDataDir) {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (!fs.existsSync(userDataDir)) break;
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
        if (!fs.existsSync(userDataDir)) break;
      } catch {}
      await sleep(50);
    }
  }

  if (tmpDir) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmdirSync(tmpDir);
        break;
      } catch (err) {
        if (!err || (err.code !== 'EBUSY' && err.code !== 'EPERM')) break;
        await sleep(40);
      }
    }
  }

  if (cacheLockPath && cacheLockToken) {
    try {
      if (fs.readFileSync(cacheLockPath, 'utf8') === cacheLockToken) {
        fs.unlinkSync(cacheLockPath);
      }
    } catch {}
  }
}

main().catch(() => {}).finally(() => { process.exit(0); });
