import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { GetObjectCommand, PutObjectCommand, DeleteObjectCommand, S3Client, paginateListObjectsV2 } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getCodeGraphDir } from '../directory';
import { getDatabasePath } from '../db';
import { CURRENT_SCHEMA_VERSION, getCurrentVersion } from '../db/migrations';
import { createDatabase } from '../db/sqlite-adapter';
import { assertScipRunPolicy } from '../db/scip-guard';
import { CONFIG_LEAF_LANGUAGES, FileLock, validatePathWithinRoot } from '../utils';
import { checkId, currentRevision, inspectIndex, register, s3Location } from './catalog';
import { sqliteHome } from './home';
import { decodeDelta, encodeDelta, maxPatchBytes } from './delta';
import { appendDelta, deltaBudget, MAX_MANIFEST_BYTES, parseManifest, parts,
  type FileIdentity, type Manifest, type Part, type Snapshot } from './manifest';

export function location(uri = s3Location()): { Bucket: string; prefix: string } {
  const parts = uri?.match(/^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?:\/([a-zA-Z0-9_.\/-]*))?$/);
  if (!parts || parts[2]?.split('/').some(p => p === '..' || p === '.')) {
    throw new Error('Use --s3 s3://bucket/prefix, SQLITECG_S3 or sqlitecg setup s3://bucket/prefix.');
  }
  const prefix = (parts[2] ?? '').replace(/\/+$/, '');
  return { Bucket: parts[1]!, prefix: prefix ? prefix + '/' : '' };
}

export async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function matches(file: string, expected: FileIdentity): Promise<boolean> {
  return fs.existsSync(file) && fs.statSync(file).size === expected.bytes && await digest(file) === expected.sha256;
}

export function objectKey(part: Part): string {
  const ext = { raw: 'sqlite', gzip: 'sqlite.gz', delta: 'delta.gz' }[part.kind];
  return 'objects/' + part.object.sha256 + '.' + ext;
}

async function compress(source: NodeJS.ReadableStream | Iterable<Buffer>, file: string): Promise<FileIdentity> {
  await pipeline(source, createGzip(), fs.createWriteStream(file, { mode: 0o600, flags: 'wx' }));
  return { bytes: fs.statSync(file).size, sha256: await digest(file) };
}

// Check the transfer and the decoded file independently. Enforce the size
// ceiling while streaming so a corrupt gzip cannot fill the cache volume.
function checkStream(expected: FileIdentity | number): Transform {
  let count = 0;
  const limit = typeof expected === 'number' ? expected : expected.bytes;
  const hash = typeof expected === 'number' ? undefined : createHash('sha256');
  return new Transform({
    transform(chunk, _encoding, done) {
      count += chunk.length;
      if (count > limit) return done(new Error('Oversized SQLiteCG object'));
      hash?.update(chunk);
      done(null, chunk);
    },
    flush(done) {
      if (typeof expected !== 'number' && (count !== expected.bytes || hash!.digest('hex') !== expected.sha256)) {
        return done(new Error('SQLiteCG object length or SHA-256 mismatch'));
      }
      done();
    },
  });
}

// A SQLite snapshot must include committed WAL pages. Never copy a live .db
// file on its own. VACUUM INTO also excludes deleted pages from the upload.
export function snapshot(root: string, output: string, includeSource: boolean): void {
  const lock = new FileLock(path.join(getCodeGraphDir(root), 'spannercg.lock'));
  lock.acquire();
  try {
    const { db } = createDatabase(getDatabasePath(root), { readOnly: true });
    try {
      db.prepare('VACUUM INTO ?').run(output);
    } finally { db.close(); }
  } finally { lock.release(); }

  const { db } = createDatabase(output);
  try {
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; DROP TABLE IF EXISTS sqlitecg_source');
    // The external-content FTS index follows nodes.rowid, which VACUUM may renumber.
    db.exec("INSERT INTO nodes_fts(nodes_fts) VALUES ('rebuild')");
    if (includeSource) {
      db.exec('CREATE TABLE sqlitecg_source(path TEXT PRIMARY KEY, body TEXT NOT NULL)');
      const insert = db.prepare('INSERT INTO sqlitecg_source VALUES (?,?)');
      db.transaction(() => {
        for (const row of db.prepare('SELECT path, content_hash, language FROM files').iterate()) {
          // Match the MCP keys-only rule for configuration files.
          if (CONFIG_LEAF_LANGUAGES.has(row.language)) continue;
          const file = validatePathWithinRoot(root, row.path);
          if (!file || !fs.statSync(file).isFile()) throw new Error(`Unsafe source path: ${row.path}`);
          const text = fs.readFileSync(file, 'utf8');
          if (createHash('sha256').update(text).digest('hex') !== row.content_hash) {
            throw new Error(`${row.path} changed since indexing. Run sync before publishing source.`);
          }
          insert.run(row.path, text);
        }
      })();
    }
  } finally { db.close(); }
}

export function verifyDatabase(file: string, manifest: Snapshot): void {
  const { db } = createDatabase(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    if (getCurrentVersion(db) !== CURRENT_SCHEMA_VERSION ||
        db.pragma('quick_check', { simple: true }) !== 'ok' ||
        !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlitecg_source'").get() !== manifest.source) {
      throw new Error('Damaged or incompatible SQLiteCG database');
    }
    db.prepare("SELECT id FROM nodes_fts WHERE nodes_fts MATCH 'sqlitecg' LIMIT 1").get();
    db.prepare('SELECT source, target, kind FROM edges LIMIT 1').get();
    if (!!inspectIndex(file).scip !== manifest.scip) throw new Error('SCIP metadata mismatch');
  } finally { db.close(); }
}

export function manifestKey(id: string): string {
  return 'repos/' + Buffer.from(checkId(id)).toString('base64url') + '.json';
}

export async function encodeSnapshot(file: string, info: Snapshot, prev: Manifest | undefined,
  prior: string | undefined, raw: boolean, full: boolean): Promise<{ manifest: Manifest; body?: string }> {
  if (raw) return { manifest: { ...info, format: 1 }, body: file };
  if (!full && prev && prev.format !== 1 && prev.sha256 === info.sha256) {
    return { manifest: { ...prev, ...info } };
  }
  const budget = !full && prev ? deltaBudget(prev, info) : 0;
  if (prev && prior && budget > 0 && fs.existsSync(prior)) {
    // Pin the file before verifying it. Another publisher may atomically
    // replace its cached copy between hashing and reading the delta input.
    const pinned = file + '.prior';
    fs.copyFileSync(prior, pinned, fs.constants.COPYFILE_FICLONE);
    if (await matches(pinned, prev)) {
      const body = file + '.delta.gz';
      const gzip = await compress(encodeDelta(pinned, file), body);
      if (gzip.bytes <= budget) return { manifest: appendDelta(prev, info, gzip), body };
    }
  }
  const body = file + '.gz';
  return { manifest: { ...info, format: 2, gzip: await compress(fs.createReadStream(file), body) }, body };
}

async function download(stream: Readable, part: Part, file: string, prior?: string): Promise<void> {
  const output = (dest: string) => fs.createWriteStream(dest, { mode: 0o600, flags: 'wx' });
  const check = checkStream(part.result);
  if (part.kind === 'raw') {
    await pipeline(stream, check, output(file));
  } else if (part.kind === 'gzip') {
    await pipeline(stream, checkStream(part.object), createGunzip(), check, output(file));
  } else {
    const patch = file + '.delta';
    await pipeline(stream, checkStream(part.object), createGunzip(),
      checkStream(maxPatchBytes(part.result.bytes)), output(patch));
    if (!prior) throw new Error('Missing SQLiteCG delta base');
    await pipeline(decodeDelta(prior, patch, part.result.bytes), check, output(file));
    fs.unlinkSync(patch);
  }
}

// A scratch destination lets CI restore a base without registering it in a user's catalog.
export async function restoreSnapshot(manifest: Manifest, open: (key: string) => Promise<Readable>, scratch?: string) {
  const { id } = manifest;
  const dir = scratch ? path.dirname(scratch) : path.join(sqliteHome(), 'cache');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cached = (raw: FileIdentity) => path.join(dir, raw.sha256 + '.sqlite');
  const file = scratch ?? cached(manifest);
  const chain = parts(manifest);
  // Start at the newest verified local ancestor. A cold, corrupt or
  // out-of-date cache falls back to the complete base and its suffix.
  let start = 0;
  if (!scratch) {
    for (let i = chain.length - 1; i >= 0; i--) {
      const { result } = chain[i]!;
      if (await matches(cached(result), result)) { start = i + 1; break; }
    }
  }
  const transferred = chain.slice(start);
  if (!transferred.length) {
    verifyDatabase(file, manifest);
  } else {
    const tmp = fs.mkdtempSync(path.join(dir, '.download-'));
    try {
      let prior = start ? cached(chain[start - 1]!.result) : undefined;
      for (const [i, part] of transferred.entries()) {
        const next = path.join(tmp, i + '.sqlite');
        await download(await open(objectKey(part)), part, next, prior);
        if (i > 0 && prior) fs.unlinkSync(prior); // Only disposable intermediates.
        prior = next;
      }
      verifyDatabase(prior!, manifest);
      fs.renameSync(prior!, file);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  if (!scratch) {
    register({
      id, file, root: null, updated: manifest.published, revision: manifest.revision,
      source: Number(manifest.source), ...inspectIndex(file),
    }, 'pull', manifest.published);
  }
  return { manifest, transferred };
}

export class Distribution {
  private readonly target: ReturnType<typeof location>;
  private readonly client: S3Client;

  constructor(uri?: string) {
    this.target = location(uri);
    this.client = new S3Client({ forcePathStyle: !!process.env.AWS_ENDPOINT_URL_S3 });
  }

  close(): void { this.client.destroy(); }

  private object(key: string) {
    return { Bucket: this.target.Bucket, Key: this.target.prefix + key };
  }

  private pointer(id: string) {
    return this.object(manifestKey(id));
  }

  async list(): Promise<string[]> {
    const ids: string[] = [];
    const prefix = this.target.prefix + 'repos/';
    for await (const page of paginateListObjectsV2({ client: this.client }, { Bucket: this.target.Bucket, Prefix: prefix })) {
      for (const { Key } of page.Contents ?? []) {
        const encoded = Key?.slice(prefix.length).match(/^([a-zA-Z0-9_-]+)\.json$/)?.[1];
        if (!encoded) continue;
        const id = Buffer.from(encoded, 'base64url').toString('utf8');
        if (this.pointer(id).Key === Key) ids.push(id);
      }
    }
    return ids.sort();
  }

  private async read(id: string) {
    const res = await this.client.send(new GetObjectCommand(this.pointer(id)));
    if (!res.Body || !res.ETag || (res.ContentLength ?? Infinity) > MAX_MANIFEST_BYTES) {
      (res.Body as Readable | undefined)?.destroy();
      throw new Error('Missing or oversized SQLiteCG manifest');
    }
    return { manifest: parseManifest(await res.Body.transformToString(), id), etag: res.ETag };
  }

  async remove(id: string): Promise<void> {
    const { etag } = await this.read(id);
    await this.client.send(new DeleteObjectCommand({ ...this.pointer(id), IfMatch: etag }));
  }

  // Keep one private, replaceable copy per destination. This is separate from
  // both the mutable checkout and the catalog of downloaded read-only files.
  private publisherFile(id: string): string {
    const key = createHash('sha256').update(JSON.stringify(this.pointer(id))).digest('hex');
    return path.join(sqliteHome(), 'published', key + '.sqlite');
  }

  async publish(root: string, id: string, opts: {
    storeSource?: boolean; scipGuard?: boolean; scip?: string[]; builtNow: boolean; compress?: boolean;
    fullSnapshot?: boolean; stateless?: boolean;
  }, base?: { etag: string; file: string }) {
    const previous = await this.read(id).catch(err => {
      if (err.name === 'NoSuchKey') return undefined;
      throw err;
    });
    if (base && previous?.etag !== base.etag) throw new Error('Published index changed during sync. Retry from the latest version.');
    const saved = opts.stateless ? undefined : this.publisherFile(id);
    const parent = saved ? path.dirname(saved) : os.tmpdir();
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(path.join(parent, '.sqlitecg-publish-'));
    try {
      const file = path.join(dir, 'graph.sqlite');
      snapshot(root, file, !!opts.storeSource);
      const details = inspectIndex(file);
      // A sync can leave stamps on unchanged files after other files lost
      // their compiler edges. Require a complete corpus and, for inline
      // publications, an actual artifact on the current run.
      const verified = !!details.scip && details.hasScipCorpus && (!opts.builtNow || !!opts.scip?.length);
      await assertScipRunPolicy({ scipCoverageExists: async () => !!previous?.manifest.scip },
        { scipSupplied: verified, acknowledged: opts.scipGuard === false });
      const info: Snapshot = {
        id, revision: currentRevision(root), published: new Date().toISOString(),
        bytes: fs.statSync(file).size, sha256: await digest(file), source: !!opts.storeSource, scip: !!details.scip,
      };
      verifyDatabase(file, info);
      const { manifest, body } = await encodeSnapshot(file, info, previous?.manifest,
        base?.file ?? saved, opts.compress === false, !!opts.fullSnapshot);
      const json = JSON.stringify(manifest);
      if (Buffer.byteLength(json) > MAX_MANIFEST_BYTES) throw new Error('Oversized SQLiteCG manifest');
      const upload = body ? parts(manifest).at(-1)! : undefined;
      if (upload && body) {
        await new Upload({ client: this.client, params: {
          ...this.object(objectKey(upload)), Body: fs.createReadStream(body),
          ContentLength: upload.object.bytes,
          ContentType: upload.kind === 'raw' ? 'application/vnd.sqlite3' : 'application/gzip',
        }}).done();
      }
      // Publish the new chain only after the immutable object is durable.
      if (body || previous?.manifest.revision !== info.revision) {
        try {
          await this.client.send(new PutObjectCommand({
            ...this.pointer(id), Body: json, ContentType: 'application/json',
            ...(previous ? { IfMatch: previous.etag } : { IfNoneMatch: '*' }),
          }));
        } catch (err) {
          const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
          if (status === 409 || status === 412) {
            throw new Error('Published index changed during upload. Retry from the latest version.', { cause: err });
          }
          throw err;
        }
      }
      if (saved) {
        try { fs.renameSync(file, saved); }
        catch { console.warn('Could not cache the published snapshot. Next update may require a full upload.'); }
      }
      return { manifest, transferred: upload ? [upload] : [] };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  async pull(id: string, scratch?: string) {
    const { manifest, etag } = await this.read(id);
    const result = await restoreSnapshot(manifest, async key => {
      const res = await this.client.send(new GetObjectCommand(this.object(key)));
      if (!res.Body) throw new Error('Missing S3 object body');
      return res.Body as Readable;
    }, scratch);
    return { ...result, etag };
  }
}
