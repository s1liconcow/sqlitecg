import type { Command } from 'commander';
import type { Distribution, Manifest } from './distribution';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDatabasePath } from '../db';
import { checkId, entries, entryById, projectId, registerLocal, s3Location, startJob, unregister } from './catalog';
import { sqliteHome } from './home';

export interface WriterOptions {
  repoId?: string;
  publish?: boolean;
  compress?: boolean;
  s3?: string;
  storeSource?: boolean;
  scipGuard?: boolean;
  scip?: string[];
  job?: ReturnType<typeof startJob>;
}

async function withS3<T>(uri: string | undefined, fn: (s3: Distribution) => Promise<T>): Promise<T> {
  const { Distribution } = await import('./distribution');
  const s3 = new Distribution(uri);
  try { return await fn(s3); } finally { s3.close(); }
}

// Resolve identity before redirecting to disposable storage, and before a
// rebuild can replace the existing checkout's index.
export async function prepareWriter(root: string, opts: WriterOptions, stateless: boolean): Promise<void> {
  opts.repoId = projectId(root, opts.repoId);
  if (stateless || opts.publish) {
    const { location } = await import('./distribution');
    location(opts.s3);
  } else if (opts.s3 || opts.storeSource || opts.compress === false) {
    throw new Error('Add --publish to distribute this index to S3.');
  }
  if (!stateless) {
    const old = entryById(opts.repoId);
    if (old?.root && old.file !== getDatabasePath(root) && fs.existsSync(old.file)) {
      throw new Error('Repository ID is already in use. Specify a different --repo-id.');
    }
  }
}

export function trackWriter(opts: WriterOptions, kind: 'index' | 'sync', started: string): void {
  opts.job = startJob(opts.repoId!, kind, started, !!opts.scip?.length);
}

function sizes(m: Manifest): string {
  return m.format === 2 ? `${m.gzip.bytes} bytes gzip, ${m.bytes} bytes SQLite` : `${m.bytes} bytes SQLite`;
}

async function publish(root: string, id: string, opts: WriterOptions, base?: string, builtNow = false): Promise<void> {
  if (!fs.existsSync(getDatabasePath(root))) throw new Error('Run sqlitecg index before publishing.');
  const manifest = await withS3(opts.s3, s3 => s3.publish(root, id, {
    storeSource: opts.storeSource, scipGuard: opts.scipGuard, scip: opts.scip, builtNow, compress: opts.compress,
  }, base));
  console.log(`Published ${id} (${sizes(manifest)}, SQLite SHA-256 ${manifest.sha256})`);
}

export async function hydrate(root: string, opts: WriterOptions): Promise<string> {
  const id = projectId(root, opts.repoId);
  const { etag } = await withS3(opts.s3, s3 => s3.pull(id, getDatabasePath(root)));
  return etag;
}

export async function finishWriter(root: string, opts: WriterOptions, kind: 'index' | 'sync',
  started: string, stateless: boolean, base?: string): Promise<void> {
  const id = stateless ? projectId(root, opts.repoId) : registerLocal(root, opts.repoId, kind, started, opts.job).id;
  if (stateless || opts.publish) await publish(root, id, opts, base, true);
}

async function pull(s3: Distribution, id?: string, all?: boolean): Promise<void> {
  if (!!id === !!all) throw new Error('Specify a repository ID or --all.');
  for (const repo of id ? [id] : await s3.list()) {
    const { hit, manifest } = await s3.pull(repo);
    console.log(hit ? `Cached ${repo} (${manifest.bytes} bytes SQLite)` : `Downloaded ${repo} (${sizes(manifest)})`);
  }
}

export function registerSqliteCommands(program: Command): void {
  const rawHelp = 'Publish an uncompressed SQLite snapshot for older readers';
  for (const command of program.commands) {
    if (['index', 'sync'].includes(command.name())) {
      command.option('--repo-id <id>', 'Local catalog and S3 name, e.g. team/project')
        .option('--publish', 'Publish to S3 after success')
        .option('--no-compress', rawHelp)
        .option('--s3 <uri>', 'S3 location for --publish or --no-local-state');
    }
    if (command.name() === 'repos') command.option('--remote', 'List published S3 IDs')
      .option('--s3 <uri>', 'Override the configured S3 location');
  }

  program.command('setup [uri]').description('Initialize the local catalog and optionally set s3://bucket/prefix')
    .action(async (uri?: string) => {
      if (uri) {
        const { location } = await import('./distribution');
        location(uri);
        s3Location(uri);
      }
      console.log(`SQLiteCG catalog in ${sqliteHome()} (${entries().length} repositories)`);
      console.log(`S3 distribution: ${s3Location() ?? 'disabled'}`);
    });

  program.command('connect <uri>').description('Save an S3 location and discover indexes or download a selection')
    .option('--repo <id>', 'Download this repository')
    .option('--all', 'Download every repository')
    .action(async (uri: string, opts: { repo?: string; all?: boolean }) => {
      await withS3(uri, async s3 => {
        if (opts.repo || opts.all) await pull(s3, opts.repo, opts.all);
        else console.log((await s3.list()).join('\n'));
      });
      s3Location(uri);
    });

  program.command('publish [path]').description('Upload a consistent snapshot of an existing local index')
    .option('--no-compress', rawHelp)
    .option('--s3 <uri>', 'Override the configured S3 location')
    .option('--repo-id <id>', 'Publish as this repository ID')
    .option('--store-source', 'Include indexed source files after checking their content hashes')
    .option('--no-scip-guard', 'Allow replacing a SCIP index with a heuristic index')
    .action(async (dir: string | undefined, opts: WriterOptions) => {
      const root = path.resolve(dir ?? '.');
      await publish(root, projectId(root, opts.repoId), opts);
    });

  program.command('pull [id]').description('Download or refresh the local cache from S3')
    .option('--all', 'Download every repository')
    .option('--s3 <uri>', 'Override the configured S3 location')
    .action(async (id: string | undefined, opts: { all?: boolean; s3?: string }) =>
      withS3(opts.s3, s3 => pull(s3, id, opts.all)));

  program.command('drop-repo <id>').description('Unregister an index locally or remove its S3 manifest')
    .option('-y, --yes', 'Confirm removal')
    .option('--remote', 'Remove the S3 manifest only')
    .option('--s3 <uri>', 'Override the configured S3 location')
    .action(async (id: string, opts: { yes?: boolean; remote?: boolean; s3?: string }) => {
      checkId(id);
      if (!opts.yes) throw new Error('Pass --yes to confirm removal.');
      if (opts.remote) await withS3(opts.s3, s3 => s3.remove(id));
      else if (!unregister(id)) throw new Error('Unknown local repository: ' + id);
      console.log(opts.remote ? 'Unpublished ' + id : 'Unregistered ' + id);
    });
}

export async function listRemote(opts: { json?: boolean; s3?: string }): Promise<void> {
  const ids = await withS3(opts.s3, s3 => s3.list());
  console.log(opts.json ? JSON.stringify(ids) : ids.join('\n'));
}
