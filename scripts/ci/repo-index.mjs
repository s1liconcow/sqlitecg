// Run from the repository root after npm run build.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getDatabasePath } from '../../dist/db/index.js';
import { digest, encodeSnapshot, manifestKey, objectKey, restoreSnapshot, snapshot } from '../../dist/sqlite/distribution.js';
import { MAX_MANIFEST_BYTES, parseManifest, parts } from '../../dist/sqlite/manifest.js';

const output = '.sqlitecg';
const { repoId: id } = JSON.parse(fs.readFileSync('spannercg.json', 'utf8'));
const pointer = join(output, manifestKey(id));
const open = async key => fs.createReadStream(join(output, key));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const read = () => parseManifest(fs.readFileSync(pointer, 'utf8'), id);

async function refresh(tmp) {
  const revision = git('rev-parse', 'HEAD').trim();
  // Ignore the bot's own index commit. This works in a shallow checkout.
  const tree = git('ls-tree', '-z', revision).split('\0').filter(row => !row.endsWith('\t' + output));
  const inputSha256 = createHash('sha256').update(tree.join('\0')).digest('hex');
  const prior = join(tmp, 'prior.sqlite');
  let prev;
  if (fs.existsSync(pointer)) {
    const candidate = read();
    if (candidate.source || candidate.scip) throw new Error('Expected a graph-only repository index');
    try {
      await restoreSnapshot(candidate, open, prior);
      prev = candidate;
    } catch (error) {
      console.warn('Rebuilding incompatible or damaged repository index:', error.message);
    }
    if (prev?.inputSha256 === inputSha256) {
      console.log('Verified current index for ' + prev.revision);
      return;
    }
  }

  // Index only committed files. Keep the local catalog and mutable database
  // outside the checkout, including on a developer's machine.
  const root = join(tmp, 'project');
  const archive = join(tmp, 'project.tar');
  fs.mkdirSync(root);
  git('archive', '-o', archive, revision, '--', '.', ':(exclude)' + output);
  execFileSync('tar', ['-xf', archive, '-C', root]);
  process.env.SPANNERCG_DIR = '.spannercg';
  if (prev) {
    fs.mkdirSync(join(root, '.spannercg'));
    fs.copyFileSync(prior, getDatabasePath(root));
  }
  execFileSync(process.execPath, [resolve('dist/bin/sqlitecg.js'), prev ? 'sync' : 'index',
    root, '--repo-id', id, '--quiet'], {
    cwd: root, stdio: 'inherit',
    env: { PATH: process.env.PATH, HOME: tmp, SQLITECG_HOME: join(tmp, 'home'), SPANNERCG_NO_DAEMON: '1' },
  });
  const file = join(tmp, 'next.sqlite');
  snapshot(root, file, false);
  const info = {
    id, revision, inputSha256, source: false, scip: false, published: new Date().toISOString(),
    bytes: fs.statSync(file).size, sha256: await digest(file),
  };
  const { manifest, body } = await encodeSnapshot(file, info, prev, prior, false, false);
  const json = JSON.stringify(manifest) + '\n';
  if (Buffer.byteLength(json) > MAX_MANIFEST_BYTES) throw new Error('Oversized manifest');
  const keys = parts(manifest).map(objectKey);
  fs.mkdirSync(join(output, 'objects'), { recursive: true });
  if (body) fs.copyFileSync(body, join(output, keys.at(-1)));
  // Replay from disk and run SQLite checks before replacing the pointer.
  await restoreSnapshot(parseManifest(json, id), open, join(tmp, 'check.sqlite'));
  fs.mkdirSync(join(output, 'repos'), { recursive: true });
  fs.writeFileSync(pointer + '.tmp', json);
  fs.renameSync(pointer + '.tmp', pointer);
  for (const name of fs.readdirSync(join(output, 'objects'))) {
    if (/^[a-f0-9]{64}\.(delta|sqlite)\.gz$/.test(name) && !keys.includes('objects/' + name)) {
      fs.unlinkSync(join(output, 'objects', name));
    }
  }
  console.log(`Verified ${id} at ${revision}, ${info.bytes} bytes SQLite, ${body ? fs.statSync(body).size : 0} new compressed bytes`);
}

if (process.argv[2] === 'load') {
  const { manifest } = await restoreSnapshot(read(), open);
  console.log('Loaded ' + manifest.id + ' at ' + manifest.revision);
} else if (process.argv[2] === 'refresh') {
  const tmp = fs.mkdtempSync(join(tmpdir(), 'sqlitecg-refresh-'));
  try { await refresh(tmp); }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
} else {
  throw new Error('Expected refresh or load');
}
