import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { location, manifestKey, objectKey, restoreSnapshot } from '../../dist/sqlite/distribution.js';
import { parseManifest, parts } from '../../dist/sqlite/manifest.js';
import { createPublicBucket, execute } from './cloudflare.mjs';

const config = JSON.parse(fs.readFileSync('spannercg.json', 'utf8'));
const { repoId: id, sqlitecg } = config;
const { Bucket, prefix } = location(sqlitecg.r2);
const token = process.env.CLOUDFLARE_API_TOKEN;
let account = process.env.CLOUDFLARE_ACCOUNT_ID;
const bootstrap = sqlitecg.publicUrl === 'https://raw.githubusercontent.com/' + id + '/main/.sqlitecg';

async function publish(tmp) {
  const pointer = manifestKey(id);
  const local = key => join('.sqlitecg', key);
  const json = fs.readFileSync(local(pointer), 'utf8');
  const manifest = parseManifest(json, id);
  if (manifest.source || manifest.scip) throw new Error('Expected a graph-only repository index');
  await restoreSnapshot(manifest, async key => fs.createReadStream(local(key)), join(tmp, 'local.sqlite'));

  let base = sqlitecg.publicUrl;
  if (bootstrap) {
    const { accountId, domain } = await createPublicBucket(token, account, Bucket);
    account = accountId;
    base = 'https://' + domain + '/' + prefix;
    base = base.replace(/\/$/, '');
    console.log('Created public R2 bucket at ' + base);
  } else if (!account) {
    account = (await execute(token, account, 'async () => ({ accountId })')).accountId;
  }
  if (!/^[a-f0-9]{32}$/.test(account) || !/^https:\/\/pub-[a-z0-9-]+\.r2\.dev$/.test(new URL(base).origin)
      || base + '/' !== new URL(base).origin + '/' + prefix) throw new Error('Check Cloudflare account and public URL');

  // Never send the token to the public host. The API accepts binary objects
  // using the same bearer token as MCP, so CI needs no separate S3 keys.
  async function put(key) {
    const api = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/r2/buckets/' + Bucket;
    const response = await fetch(api + '/objects/' + encodeURIComponent(prefix + key), {
      method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(120_000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
      body: fs.readFileSync(local(key)),
    });
    if (!response.ok || !(await response.json()).success) throw new Error(`Upload of ${key} failed (HTTP ${response.status})`);
    console.log('Uploaded ' + key);
  }

  async function read(key, method = 'GET') {
    return fetch(base + '/' + key, {
      method, credentials: 'omit', redirect: 'error', headers: { 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(120_000),
    });
  }
  // A newly enabled r2.dev domain can take time to resolve.
  async function get(key) {
    for (let i = 0; i < 7; i++) {
      const response = await read(key).catch(() => undefined);
      if (response?.status === 200 && response.body) return response;
      await response?.body?.cancel();
      await delay(1000 * (i + 1));
    }
    throw new Error('Anonymous GET failed for ' + key);
  }

  for (const part of parts(manifest)) {
    const key = objectKey(part);
    if (!bootstrap) {
      const existing = await read(key, 'HEAD');
      if (existing.ok && Number(existing.headers.get('content-length')) === part.object.bytes) continue;
      if (!existing.ok && existing.status !== 404) throw new Error(`R2 HEAD failed (HTTP ${existing.status})`);
    }
    await put(key);
  }
  // Verify every public byte, the patch chain and SQLite before switching readers.
  await restoreSnapshot(manifest, async key => Readable.fromWeb((await get(key)).body), join(tmp, 'public.sqlite'));
  await put(pointer);
  if (await (await get(pointer)).text() !== json) throw new Error('Public manifest mismatch');
  if (bootstrap) {
    sqlitecg.publicUrl = base;
    fs.writeFileSync('spannercg.json', JSON.stringify(config, null, 2) + '\n');
  }
  console.log('Verified public index at ' + base + '/' + pointer);
}

if (token) {
  const tmp = fs.mkdtempSync(join(tmpdir(), 'sqlitecg-r2-'));
  try { await publish(tmp); }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
} else if (bootstrap && process.argv.includes('--allow-git-only')) {
  console.warn('::warning::CLOUDFLARE_API_TOKEN is absent. Updating the Git mirror only.');
} else {
  throw new Error('Set CLOUDFLARE_API_TOKEN for R2 publishing');
}
