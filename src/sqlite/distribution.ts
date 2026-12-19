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

interface FileIdentity {
  bytes: number;
  sha256: string;
}

interface Snapshot extends FileIdentity {
  id: string;
  revision: string | null;
  published: string;
  source: boolean;
  scip: boolean;
}

// The top-level identity always describes the SQLite file. Transport changes
// must not invalidate existing caches or change the name of a local snapshot.
export type Manifest = Snapshot & ({ format: 1 } | { format: 2; gzip: FileIdentity });

export function location(uri = s3Location()): { Bucket: string; prefix: string } {
  const parts = uri?.match(/^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?:\/([a-zA-Z0-9_.\/-]*))?$/);
  if (!parts || parts[2]?.split('/').some(p => p === '..' || p === '.')) {
    throw new Error('Use --s3 s3://bucket/prefix, SQLITECG_S3 or sqlitecg setup s3://bucket/prefix.');
  }
  const prefix = (parts[2] ?? '').replace(/\/+$/, '');
  return { Bucket: parts[1]!, prefix: prefix ? prefix + '/' : '' };
}

function validIdentity(value: FileIdentity | undefined): boolean {
  return !!value && Number.isSafeInteger(value.bytes) && value.bytes > 0 &&
    typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.sha256);
}

function parseManifest(raw: string, id: string): Manifest {
  const m = JSON.parse(raw);
  if (!validIdentity(m) || m.id !== id ||
      !(m.format === 1 || (m.format === 2 && validIdentity(m.gzip))) ||
      typeof m.published !== 'string' || !Number.isFinite(Date.parse(m.published)) ||
      !(m.revision === null || (typeof m.revision === 'string' && /^[0-9a-f]{40,64}$/.test(m.revision))) ||
      typeof m.source !== 'boolean' || typeof m.scip !== 'boolean') {
    throw new Error(`Invalid SQLiteCG manifest for ${id}`);
  }
  return m;
}

async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function objectKey(m: Manifest): string {
  return m.format === 2 ? `objects/${m.gzip.sha256}.sqlite.gz` : `objects/${m.sha256}.sqlite`;
}

// Check the transfer and the decoded file independently. Enforce the size
// ceiling while streaming so a corrupt gzip cannot fill the cache volume.
function checkStream(expected: FileIdentity): Transform {
  let count = 0;
  const hash = createHash('sha256');
  return new Transform({
    transform(chunk, _encoding, done) {
      count += chunk.length;
      if (count > expected.bytes) return done(new Error('Oversized SQLiteCG object'));
      hash.update(chunk);
      done(null, chunk);
    },
    flush(done) {
      if (count !== expected.bytes || hash.digest('hex') !== expected.sha256) {
        return done(new Error('SQLiteCG object length or SHA-256 mismatch'));
      }
      done();
    },
  });
}

// A SQLite snapshot must include committed WAL pages. Never copy a live .db
// file on its own. VACUUM INTO also excludes deleted pages from the upload.
function snapshot(root: string, output: string, includeSource: boolean): void {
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

function verifyDatabase(file: string, manifest: Snapshot): void {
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
    return this.object('repos/' + Buffer.from(checkId(id)).toString('base64url') + '.json');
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
    if (!res.Body || !res.ETag || (res.ContentLength ?? Infinity) > 4096) {
      (res.Body as Readable | undefined)?.destroy();
      throw new Error('Missing or oversized SQLiteCG manifest');
    }
    return { manifest: parseManifest(await res.Body.transformToString(), id), etag: res.ETag };
  }

  async remove(id: string): Promise<void> {
    const { etag } = await this.read(id);
    await this.client.send(new DeleteObjectCommand({ ...this.pointer(id), IfMatch: etag }));
  }

  async publish(root: string, id: string, opts: {
    storeSource?: boolean; scipGuard?: boolean; scip?: string[]; builtNow: boolean; compress?: boolean;
  }, base?: string): Promise<Manifest> {
    const previous = await this.read(id).catch(err => {
      if (err.name === 'NoSuchKey') return undefined;
      throw err;
    });
    if (base && previous?.etag !== base) throw new Error('Published index changed during sync. Retry from the latest version.');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlitecg-publish-'));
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
      let body = file;
      let manifest: Manifest;
      if (opts.compress === false) {
        manifest = { ...info, format: 1 };
      } else {
        body = file + '.gz';
        await pipeline(fs.createReadStream(file), createGzip(), fs.createWriteStream(body, { mode: 0o600, flags: 'wx' }));
        manifest = { ...info, format: 2, gzip: { bytes: fs.statSync(body).size, sha256: await digest(body) } };
      }
      // Only publish the pointer after the entire immutable object is durable.
      await new Upload({ client: this.client, params: {
        ...this.object(objectKey(manifest)),
        Body: fs.createReadStream(body),
        ContentLength: manifest.format === 2 ? manifest.gzip.bytes : manifest.bytes,
        ContentType: manifest.format === 2 ? 'application/gzip' : 'application/vnd.sqlite3',
      }}).done();
      await this.client.send(new PutObjectCommand({
        ...this.pointer(id), Body: JSON.stringify(manifest), ContentType: 'application/json',
        ...(previous ? { IfMatch: previous.etag } : { IfNoneMatch: '*' }),
      }));
      return manifest;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // A scratch destination is used only by stateless CI sync. End-user pulls
  // install into a content-addressed cache and switch the catalog last.
  async pull(id: string, scratch?: string) {
    const { manifest, etag } = await this.read(id);
    const dir = scratch ? path.dirname(scratch) : path.join(sqliteHome(), 'cache');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = scratch ?? path.join(dir, manifest.sha256 + '.sqlite');
    const hit = !scratch && fs.existsSync(file) && fs.statSync(file).size === manifest.bytes &&
      await digest(file) === manifest.sha256;
    if (hit) {
      verifyDatabase(file, manifest);
    } else {
      const tmp = fs.mkdtempSync(path.join(dir, '.download-'));
      try {
        const part = path.join(tmp, 'graph.sqlite');
        const res = await this.client.send(new GetObjectCommand(this.object(objectKey(manifest))));
        if (!res.Body) throw new Error('Missing S3 object body');
        const output = fs.createWriteStream(part, { mode: 0o600, flags: 'wx' });
        if (manifest.format === 2) {
          await pipeline(res.Body as Readable, checkStream(manifest.gzip), createGunzip(), checkStream(manifest), output);
        } else {
          await pipeline(res.Body as Readable, checkStream(manifest), output);
        }
        verifyDatabase(part, manifest);
        fs.renameSync(part, file);
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    }
    if (!scratch) {
      register({
        id, file, root: null, updated: manifest.published, revision: manifest.revision,
        source: Number(manifest.source), ...inspectIndex(file),
      }, 'pull', manifest.published);
    }
    return { manifest, etag, hit };
  }
}
