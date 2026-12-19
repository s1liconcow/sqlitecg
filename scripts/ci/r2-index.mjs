import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { location, manifestKey, objectKey, restoreSnapshot } from '../../dist/sqlite/distribution.js';
import { parseManifest, parts } from '../../dist/sqlite/manifest.js';

const config = JSON.parse(fs.readFileSync('spannercg.json', 'utf8'));
const { repoId: id, sqlitecg } = config;
const { Bucket, prefix } = location(sqlitecg.r2);
const {
  CLOUDFLARE_ACCOUNT_ID: account,
  R2_ACCESS_KEY_ID: accessKeyId,
  R2_SECRET_ACCESS_KEY: secretAccessKey,
} = process.env;
const bootstrap = sqlitecg.publicUrl === 'https://raw.githubusercontent.com/' + id + '/main/.sqlitecg';

async function publish(tmp, s3, base) {
  const pointer = manifestKey(id);
  const local = key => join('.sqlitecg', key);
  const json = fs.readFileSync(local(pointer), 'utf8');
  const manifest = parseManifest(json, id);
  if (manifest.source || manifest.scip) throw new Error('Expected a graph-only repository index');
  await restoreSnapshot(manifest, async key => fs.createReadStream(local(key)), join(tmp, 'local.sqlite'));

  async function put(key) {
    await s3.send(new PutObjectCommand({
      Bucket, Key: prefix + key, Body: fs.readFileSync(local(key)),
      ContentType: key === pointer ? 'application/json' : 'application/octet-stream',
    }), { abortSignal: AbortSignal.timeout(120_000) });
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

if (accessKeyId && secretAccessKey) {
  const base = bootstrap ? process.env.R2_PUBLIC_URL : sqlitecg.publicUrl;
  const origin = base && new URL(base).origin;
  if (!/^[a-f0-9]{32}$/.test(account) || !/^https:\/\/pub-[a-z0-9-]+\.r2\.dev$/.test(origin)
      || base + '/' !== origin + '/' + prefix) throw new Error('Check CLOUDFLARE_ACCOUNT_ID and the public R2 URL');
  const s3 = new S3Client({
    region: 'auto', endpoint: `https://${account}.r2.cloudflarestorage.com`, forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey }, requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  const tmp = fs.mkdtempSync(join(tmpdir(), 'sqlitecg-r2-'));
  try { await publish(tmp, s3, base); }
  finally {
    s3.destroy();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
} else if (bootstrap && !accessKeyId && !secretAccessKey && process.argv.includes('--allow-git-only')) {
  console.warn('::warning::R2 credentials are absent. Updating the Git mirror only.');
} else {
  throw new Error('Set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY for R2 publishing');
}
