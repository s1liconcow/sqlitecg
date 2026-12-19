import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { DatabaseConnection } from '../db';
import { CURRENT_SCHEMA_VERSION } from '../db/migrations';
import { QueryBuilder } from '../db/queries';
import { SqliteStore } from '../db/sqlite-store';
import { buildPortalData, type GraphSample } from '../portal/collect';
import type { CodeSearchStore } from '../portal/code-search';
import { CONFIG_LEAF_LANGUAGES, validatePathWithinRoot } from '../utils';
import { entries, entryById, history, registryRow, storedContents, type Entry } from './catalog';

function sample(entry: Entry): GraphSample {
  const conn = DatabaseConnection.openReader(entry.file);
  try {
    const db = conn.getDb();
    const queries = new QueryBuilder(db);
    const dominant = queries.getDominantFile();
    return {
      stats: queries.getStats(),
      indexedBytes: db.prepare('SELECT sum(size) AS bytes FROM files').get().bytes ?? 0,
      scipCoveredFiles: db.prepare('SELECT count(*) AS n FROM files WHERE scip_doc_hash IS NOT NULL').get().n,
      unresolvedRefs: queries.getUnresolvedReferencesCount(),
      unresolvedDistinct: db.prepare('SELECT count(DISTINCT reference_name) AS n FROM unresolved_refs').get().n,
      topUnresolvedRefs: db.prepare(`SELECT reference_name AS name, count(*) AS count FROM unresolved_refs
        GROUP BY reference_name ORDER BY count DESC LIMIT 10`).all(),
      edgesByProvenance: db.prepare(`SELECT coalesce(provenance,'heuristic') AS provenance, count(*) AS count
        FROM edges WHERE kind IN ('calls','references') GROUP BY coalesce(provenance,'heuristic')`).all(),
      dominantFile: dominant ? { path: dominant.filePath, edgeCount: dominant.edgeCount } : null,
      indexedAtMs: queries.getLastIndexedAt(), schemaVersion: CURRENT_SCHEMA_VERSION,
    };
  } finally { conn.close(); }
}

export async function collectSqlitePortal() {
  const repos = new Map(entries().map(e => [e.id, e]));
  const jobs = new Map([...repos.keys()].map(id => [id, history(id)]));
  return buildPortalData({
    instance: { backend: 'sqlite', instance: 'SQLite', project: null, registryDatabase: 'catalog.db' },
    nowMs: Date.now(),
    listRepos: async () => [...repos.values()].map(registryRow),
    listRecentJobs: async id => jobs.get(id) ?? [],
    getJobEvents: async (id, jobId) => {
      const job = jobs.get(id)?.find(j => j.job_id === jobId);
      if (!job?.finished_at || job.kind === 'pull') return [];
      const stage = job.kind.toUpperCase();
      return [
        { seq: 1, at_time: job.created_at, from_state: null, to_state: stage, detail: null },
        { seq: 2, at_time: job.finished_at, from_state: stage, to_state: job.state, detail: null },
      ];
    },
    sampleGraph: async row => sample(repos.get(row.repo_id)!),
  });
}

// Open per request so a newly downloaded snapshot is visible without restarting
// the dashboard. Only catalog IDs and indexed files are addressable from HTTP.
export async function withSqliteStore<T>(id: string, run: (store: CodeSearchStore) => Promise<T>): Promise<T> {
  const entry = entryById(id);
  if (!entry) throw new Error('No matching index');
  const conn = DatabaseConnection.openReader(entry.file);
  try {
    const db = conn.getDb();
    const queries = new QueryBuilder(db);
    const store = Object.assign(new SqliteStore(queries), {
      async getTopCallTargets(limit = 20) {
        return db.prepare(`SELECT target AS id, count(*) AS count FROM edges WHERE kind='calls'
          GROUP BY target ORDER BY count DESC LIMIT ?`).all(limit);
      },
      async getFileContents(paths: readonly string[]) {
        if (!entry.root) return storedContents(db, paths);
        const result = new Map<string, string>();
        for (const p of paths) {
          const record = queries.getFileByPath(p);
          if (!record || CONFIG_LEAF_LANGUAGES.has(record.language)) continue;
          const file = validatePathWithinRoot(entry.root, p);
          if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
          const text = fs.readFileSync(file, 'utf8');
          if (createHash('sha256').update(text).digest('hex') === record.contentHash) {
            result.set(p, text);
          }
        }
        return result;
      },
    });
    return await run(store);
  } finally { conn.close(); }
}
