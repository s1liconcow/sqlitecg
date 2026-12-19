import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { attachRepoIdentity } from '../db/attach-resolver';
import { getDatabasePath } from '../db';
import type { RegistryRepoRow, RegistryJobRow } from '../registry/registry-store';
import { sqliteHome } from './home';

export interface Entry {
  id: string;
  file: string;
  root: string | null; // null for an immutable S3 snapshot
  revision: string | null;
  updated: string;
  languages: string;
  extractor: string | null;
  scip: number;
  source: number;
}

export function checkId(id: string): string {
  if (typeof id !== 'string' || !id || id.length > 240 ||
      id.split('/').some(s => !/^[a-zA-Z0-9_.@-]+$/.test(s) || s === '.' || s === '..')) {
    throw new Error('Invalid repository ID. Use a name like team/project or pass --repo-id.');
  }
  return id;
}

function catalog<T>(fn: (db: SqliteDatabase) => T): T {
  const dir = sqliteHome();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { db } = createDatabase(path.join(dir, 'catalog.db'));
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS repos (
        id TEXT PRIMARY KEY, file TEXT NOT NULL, root TEXT, revision TEXT,
        updated TEXT NOT NULL, languages TEXT NOT NULL, extractor TEXT,
        scip INTEGER NOT NULL, source INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, kind TEXT NOT NULL, started TEXT NOT NULL,
        finished TEXT, revision TEXT, scip INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'DONE',
        heartbeat TEXT, pid INTEGER
      );
      CREATE INDEX IF NOT EXISTS recent_jobs ON jobs(repo, seq DESC);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    return fn(db);
  } finally {
    db.close();
  }
}

export function s3Location(uri?: string): string | undefined {
  if (uri) catalog(db => db.prepare("INSERT OR REPLACE INTO settings VALUES ('s3', ?)").run(uri));
  return uri || process.env.SQLITECG_S3 || catalog(db => db.prepare("SELECT value FROM settings WHERE key='s3'").get()?.value);
}

export function entries(): Entry[] {
  return catalog(db => db.prepare('SELECT * FROM repos ORDER BY updated DESC, id').all() as Entry[])
    .filter(entry => fs.existsSync(entry.file));
}

export function entryById(id: string): Entry | undefined {
  return catalog(db => db.prepare('SELECT * FROM repos WHERE id=?').get(id));
}

export function projectId(root: string, explicit?: string): string {
  const known = catalog(db => db.prepare('SELECT id FROM repos WHERE file=? ORDER BY updated DESC LIMIT 1')
    .get(getDatabasePath(root))?.id);
  const fallback = path.basename(root).replace(/[^a-zA-Z0-9_.@-]/g, '-');
  return checkId(explicit || process.env.SQLITECG_REPO_ID || known || attachRepoIdentity(root) || fallback);
}

export function currentRevision(root: string): string | null {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
  } catch { return null; }
}

export function inspectIndex(file: string): Pick<Entry, 'extractor' | 'languages' | 'scip'> & { hasScipCorpus: boolean } {
  const { db } = createDatabase(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    const metadata = db.prepare('SELECT value FROM project_metadata WHERE key=?');
    if (metadata.get('index_state')?.value !== 'complete') throw new Error('Index is incomplete. Run sqlitecg index first.');
    return {
      hasScipCorpus: !!metadata.get('scip_corpus_hash')?.value,
      extractor: metadata.get('indexed_with_extraction_version')?.value ?? null,
      languages: JSON.stringify(db.prepare('SELECT DISTINCT language FROM files ORDER BY language').all().map(r => r.language)),
      scip: Number(!!db.prepare('SELECT 1 FROM files WHERE scip_doc_hash IS NOT NULL LIMIT 1').get()),
    };
  } finally { db.close(); }
}

// Register the job before touching the graph. A normal process exit finalizes
// failures. An unclean kill leaves its last heartbeat for the dashboard.
export function startJob(id: string, kind: string, started: string, scip: boolean) {
  const seq = catalog(db => db.prepare(
    "INSERT INTO jobs(repo, kind, started, scip, state, heartbeat, pid) VALUES (?,?,?,?,?,?,?)"
  ).run(id, kind, started, Number(scip), kind.toUpperCase(), started, process.pid).lastInsertRowid);
  const timer = setInterval(() => {
    try {
      catalog(db => db.prepare('UPDATE jobs SET heartbeat=? WHERE seq=? AND finished IS NULL')
        .run(new Date().toISOString(), seq));
    } catch { /* a busy catalog should not interrupt the writer */ }
  }, 30000);
  timer.unref();
  function failed() {
    try {
      catalog(db => db.prepare("UPDATE jobs SET state='FAILED', finished=?, heartbeat=NULL WHERE seq=? AND finished IS NULL")
        .run(new Date().toISOString(), seq));
    } catch { /* don't mask the underlying command failure */ }
  }
  process.once('exit', failed);
  return { seq, stop() { clearInterval(timer); process.off('exit', failed); } };
}

type LocalJob = ReturnType<typeof startJob>;

export function register(entry: Entry, kind: string, started: string, job?: LocalJob): void {
  checkId(entry.id);
  catalog(db => {
    db.exec('BEGIN IMMEDIATE');
    const old: Entry | undefined = db.prepare('SELECT * FROM repos WHERE id=?').get(entry.id);
    if (!entry.root && old?.file === entry.file && old.updated === entry.updated) {
      db.exec('COMMIT');
      return; // Refreshing an unchanged cache is not a new indexing job.
    }
    if (old && old.file !== entry.file && old.root && fs.existsSync(old.file)) {
      throw new Error(`"${entry.id}" already has a local index in ${old.root}. Choose another --repo-id or unregister with drop-repo.`);
    }
    if (entry.root) db.prepare('DELETE FROM repos WHERE file=? AND id<>?').run(entry.file, entry.id);
    db.prepare('INSERT OR REPLACE INTO repos VALUES (?,?,?,?,?,?,?,?,?)').run(
      entry.id, entry.file, entry.root, entry.revision, entry.updated, entry.languages, entry.extractor, entry.scip, entry.source);
    if (job) {
      db.prepare("UPDATE jobs SET state='DONE', finished=?, revision=?, scip=?, heartbeat=NULL WHERE seq=? AND repo=?")
        .run(entry.updated, entry.revision, entry.scip, job.seq, entry.id);
    } else {
      db.prepare('INSERT INTO jobs(repo, kind, started, finished, revision, scip) VALUES (?,?,?,?,?,?)')
        .run(entry.id, kind, started, entry.updated, entry.revision, entry.scip);
    }
    db.exec('COMMIT');
  });
  job?.stop();
}

export function registerLocal(root: string, explicit: string | undefined, kind: string, started: string, job?: LocalJob): Entry {
  const file = getDatabasePath(root);
  const entry: Entry = {
    id: projectId(root, explicit), root, file, revision: currentRevision(root),
    updated: new Date().toISOString(), source: 1, ...inspectIndex(file),
  };
  register(entry, kind, started, job);
  return entry;
}

export function unregister(id: string): boolean {
  return catalog(db => db.transaction(() => {
    db.prepare('DELETE FROM jobs WHERE repo=?').run(id);
    return db.prepare('DELETE FROM repos WHERE id=?').run(id).changes > 0;
  })());
}

export function history(id: string): RegistryJobRow[] {
  return catalog(db => db.prepare('SELECT * FROM jobs WHERE repo=? ORDER BY seq DESC LIMIT 20').all(id)
    .map(row => {
      if (row.finished === null && row.pid) {
        try { process.kill(row.pid, 0); } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ESRCH') row.state = 'ABANDONED';
        }
      }
      return {
        job_id: String(row.seq), epoch: row.seq, kind: row.kind, target_sha: row.revision ?? '',
        state: row.state, created_at: row.started, finished_at: row.finished, heartbeat_at: row.heartbeat,
        artifact_uri: row.scip ? 'scip' : null, worker: 'sqlitecg', corpus_hash: null,
        stage_detail: null, error_stage: null, error_message: null,
      };
    }));
}

export function registryRow(entry: Entry): RegistryRepoRow {
  return {
    repo_id: entry.id, graph_database: entry.id, languages: JSON.parse(entry.languages),
    head_sha: entry.revision, updated_at: entry.updated, extractor_version: entry.extractor,
    artifact_policy: entry.scip ? 'scip' : 'tree-sitter', active_job_id: null,
    git_remote: null, default_branch: null, writer_epoch: 0,
  };
}

/** A matching repo identity lets an unindexed clone use its cached snapshot. */
export function cachedCheckout(root: string): Entry | undefined {
  const id = attachRepoIdentity(root);
  if (!id || !fs.existsSync(path.join(sqliteHome(), 'catalog.db'))) return;
  const entry = entryById(id);
  return entry && !entry.root && fs.existsSync(entry.file) ? entry : undefined;
}

export function storedContents(db: SqliteDatabase, paths: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='sqlitecg_source' AND type='table'").get()) return result;
  const select = db.prepare('SELECT body FROM sqlitecg_source WHERE path=?');
  for (const p of paths) {
    const row = select.get(p);
    if (row) result.set(p, row.body);
  }
  return result;
}
