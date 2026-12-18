#!/usr/bin/env node
// Turns failed tests in a node:test TAP file into GitHub Actions error annotations, so a failure
// shows its test name and message on the run page (and through the checks API) without opening
// the log.  Usage: node scripts/ci-annotate.mjs test-results.tap
import fs from 'node:fs';

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.log(`::error title=Tests::no TAP results at ${file || '(none)'}; the test run did not start or crashed`);
  process.exit(0);
}

const esc = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);

/** The YAML diagnostic block after a test line: `---` ... `...`, at a deeper indent. */
function diagnostics(start, indent) {
  const out = {};
  if (!/^\s*---\s*$/.test(lines[start + 1] || '')) return out;
  let key = null;
  for (let i = start + 2; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*\.\.\.\s*$/.test(l)) break;
    const m = /^(\s*)([A-Za-z]+):\s?(.*)$/.exec(l);
    if (m && m[1].length <= indent + 2) {
      key = m[2];
      const v = m[3].trim();
      out[key] = /^[|>][-+]?$/.test(v) ? '' : v.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
    } else if (key) {
      out[key] += (out[key] ? '\n' : '') + l.trim();
    }
  }
  return out;
}

let count = 0;
lines.forEach((line, i) => {
  const m = /^(\s*)not ok \d+ - (.*?)(\s+#.*)?$/.exec(line);
  if (!m) return;
  const d = diagnostics(i, m[1].length);
  // A suite fails because a test inside it failed; that test gets its own annotation.
  if (d.failureType === 'subtestsFailed') return;
  const loc = /([^\s()]+\.m?[jt]s):(\d+):\d+/.exec(d.location || '');
  const props = [`title=${escProp(m[2])}`];
  if (loc) {
    const rel = loc[1].replace(/^file:\/\//, '').replace(/\\/g, '/').replace(new RegExp(`^${process.cwd().replace(/\\/g, '/')}/`), '');
    props.push(`file=${escProp(rel)}`, `line=${loc[2]}`);
  }
  const msg = (d.error || d.failureType || 'failed').split('\n').slice(0, 20).join('\n');
  console.log(`::error ${props.join(',')}::${esc(msg)}`);
  count++;
});
if (!count) console.log('::error title=Tests::the test run failed but its TAP output has no failed test (crash or timeout?)');
