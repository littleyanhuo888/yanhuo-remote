import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const desktop = resolve(root, 'yanhuo-desktop/apps/desktop/src');
const callsFile = 'tools/desktop-trpc-calls.json';
const gapsFile = 'tools/desktop-trpc-missing.json';
const read = path => readFileSync(resolve(root, path), 'utf8');
const save = (path, list) => writeFileSync(resolve(root, path), JSON.stringify(list, null, 2) + '\n');

function scan() {
  const calls = new Set();
  for (const file of readdirSync(desktop, {recursive:true})) {
    if (!/\.tsx?$/.test(file) || /\.(test|spec)\.|__tests__/.test(file)) continue;
    const source = read(resolve(desktop, file));
    for (const [,chain] of source.matchAll(/\b(?:cloudTrpc|apiTrpcClient|cloudTrpcClient)((?:\s*\.\s*\w+)+)/g)) {
      const parts = chain.replace(/\s/g,'').split('.').slice(1);
      if (parts.length >= 3 && /^(useQuery|useMutation|useInfiniteQuery|query|mutate)$/.test(parts.pop()))
        calls.add(parts.join('.'));
    }
  }
  if (!calls.size) throw Error('Empty desktop scan');
  return [...calls].sort();
}

function compare(label, actual, expected) {
  const added = actual.filter(x => !expected.includes(x));
  const stale = expected.filter(x => !actual.includes(x));
  if (added.length || stale.length || expected.length !== new Set(expected).size) {
    console.error(label, {added, stale});
    process.exitCode = 1;
  }
}

const source = read('yanhuo-remote-v2/internal/control/trpc.go');
const body = source.match(/func \(s \*Server\) dispatchTRPC\b[\s\S]*?\n}/)[0];
const implemented = new Set();
for (const [,labels] of body.matchAll(/^\tcase\s+([^:]+):/gm))
  for (const [,name] of labels.matchAll(/"([^"]+)"/g)) implemented.add(name);

if (existsSync(desktop)) {
  const current = scan();
  if (process.argv.includes('--refresh-calls')) save(callsFile, current);
  else compare('Desktop calls', current, JSON.parse(read(callsFile)));
}
const calls = JSON.parse(read(callsFile));
const missing = calls.filter(name => !implemented.has(name));
console.log({calls:calls.length, implemented:calls.length-missing.length, missing:missing.length});
compare('Missing procedures', missing, JSON.parse(read(gapsFile)));
let base = process.env.TRPC_BASE || (existsSync(resolve(root, '.git')) ? 'HEAD' : '');
if (base && !/^0+$/.test(base)) {
  if (base !== 'HEAD' && !/^[0-9a-f]{40}$/.test(base)) throw Error('Invalid base commit');
  const git = (...args) => execFileSync('git', args, {cwd:root, encoding:'utf8', stdio:['ignore','pipe','pipe']});
  try {
    git('cat-file', '-e', base + '^{commit}');
  } catch (error) {
    if (!error.status) throw error;
    try {
      base = git('merge-base', 'HEAD', 'refs/remotes/origin/HEAD').trim();
      console.warn('TRPC_BASE unavailable, using origin default branch merge-base', base);
    } catch (fallbackError) {
      if (!fallbackError.status) throw fallbackError;
      console.warn('No TRPC_BASE or origin merge-base available, skipping historical gap comparison');
      base = '';
    }
  }
  if (base && git('ls-tree', '--name-only', base, '--', gapsFile).trim()) {
    const previous = new Set(JSON.parse(git('show', base + ':' + gapsFile)));
    const added = missing.filter(name => !previous.has(name));
    if (added.length) throw Error('New gaps: ' + added.join(', '));
  }
}
