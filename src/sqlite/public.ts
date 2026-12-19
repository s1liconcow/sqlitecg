import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { checkId } from './catalog';
import { manifestKey, restoreSnapshot } from './distribution';
import { MAX_MANIFEST_BYTES, parseManifest } from './manifest';

// Only an explicit 'pull' reads a public URL. A checkout can never change
// where the SDK sends authenticated S3 requests.
export function publicConfig(dir = process.cwd()): { id: string; url: string } {
  for (;;) {
    const file = path.join(dir, 'spannercg.json');
    if (fs.existsSync(file)) {
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof config?.sqlitecg?.publicUrl === 'string') {
        return { id: checkId(config.repoId), url: config.sqlitecg.publicUrl };
      }
      break;
    }
    if (fs.existsSync(path.join(dir, '.git')) || path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  throw new Error('Set repoId and sqlitecg.publicUrl in spannercg.json or specify a repository ID and --url or --s3.');
}

export async function pullPublic(id: string, prefix: string, scratch?: string) {
  const url = new URL(prefix);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Use a public HTTPS prefix without credentials, query parameters or fragments.');
  }
  const base = url.href.replace(/\/+$/, '');
  async function open(key: string) {
    const result = await fetch(base + '/' + key, {
      redirect: 'error', credentials: 'omit', headers: { 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(300_000),
    });
    if (result.status !== 200 || !result.body) {
      await result.body?.cancel();
      throw new Error(`Failed to download ${key} (HTTP ${result.status})`);
    }
    return Readable.fromWeb(result.body);
  }

  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of await open(manifestKey(id))) {
    bytes += chunk.length;
    if (bytes > MAX_MANIFEST_BYTES) throw new Error('Oversized SQLiteCG manifest');
    chunks.push(chunk);
  }
  return restoreSnapshot(parseManifest(Buffer.concat(chunks).toString('utf8'), id), open, scratch);
}
