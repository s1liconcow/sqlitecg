import type { Command } from 'commander';
import type { Distribution } from './distribution';
import type { Manifest, Part } from './manifest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDatabasePath } from '../db';
import { checkId, entries, entryById, projectId, registerLocal, s3Location, startJob, unregister } from './catalog';
import { sqliteHome } from './home';

export interface WriterOptions {
  repoId?: string;
  publish?: boolean;
  compress?: boolean;
  fullSnapshot?: boolean;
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
  } else if (opts.s3 || opts.storeSource || opts.compress === false || opts.fullSnapshot) {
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

function sizes(m: Manifest, transferred: Part[]): string {
  if (m.format === 1) return `${m.bytes} bytes SQLite`;
  const bytes = transferred.reduce((sum, p) => sum + p.object.bytes, 0);
  const deltas = transferred.filter(p => p.kind === 'delta').length;
  const detail = deltas ? ` (${transferred[0]?.kind === 'gzip' ? 'base + ' : ''}${deltas} delta${deltas === 1 ? '' : 's'})` : '';
  return `${bytes} bytes gzip${detail}, ${m.bytes} bytes SQLite`;
}

export interface SyncBase { etag: string; file: string }

async function publish(root: string, id: string, opts: WriterOptions, base?: SyncBase, builtNow = false, stateless = false): Promise<void> {
  if (!fs.existsSync(getDatabasePath(root))) throw new Error('Run sqlitecg index before publishing.');
  const { manifest, transferred } = await withS3(opts.s3, s3 => s3.publish(root, id, {
    storeSource: opts.storeSource, scipGuard: opts.scipGuard, scip: opts.scip, builtNow, compress: opts.compress,
    fullSnapshot: opts.fullSnapshot, stateless,
  }, base));
  console.log(`Published ${id} (${sizes(manifest, transferred)}, SQLite SHA-256 ${manifest.sha256})`);
}

export async function hydrate(root: string, opts: WriterOptions): Promise<SyncBase> {
  const id = projectId(root, opts.repoId);
  // Both copies live in the disposable workspace. Sync mutates the working
  // file, while the untouched download serves as the next delta's base.
  const file = getDatabasePath(root) + '.base';
  const { etag } = await withS3(opts.s3, s3 => s3.pull(id, file));
  fs.copyFileSync(file, getDatabasePath(root), fs.constants.COPYFILE_FICLONE);
  return { etag, file };
}

export async function finishWriter(root: string, opts: WriterOptions, kind: 'index' | 'sync',
  started: string, stateless: boolean, base?: SyncBase): Promise<void> {
  const id = stateless ? projectId(root, opts.repoId) : registerLocal(root, opts.repoId, kind, started, opts.job).id;
  if (stateless || opts.publish) await publish(root, id, opts, base, true, stateless);
}

function reportPull({ manifest, transferred }: { manifest: Manifest; transferred: Part[] }): void {
  console.log(!transferred.length ? `Cached ${manifest.id} (${manifest.bytes} bytes SQLite)` :
    `Downloaded ${manifest.id} (${sizes(manifest, transferred)})`);
}

async function pull(s3: Distribution, id?: string, all?: boolean): Promise<void> {
  if (!!id === !!all) throw new Error('Specify a repository ID or --all.');
  for (const repo of id ? [id] : await s3.list()) reportPull(await s3.pull(repo));
}

export function registerSqliteCommands(program: Command): void {
  const fullHelp = 'Publish a new full snapshot without incremental patches';
  const rawHelp = 'Publish an uncompressed SQLite snapshot for older readers';
  for (const command of program.commands) {
    if (['index', 'sync'].includes(command.name())) {
      command.option('--repo-id <id>', 'Local catalog and S3 name, e.g. team/project')
        .option('--publish', 'Publish to S3 after success')
        .option('--full-snapshot', fullHelp)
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
    .option('--full-snapshot', fullHelp)
    .option('--no-compress', rawHelp)
    .option('--s3 <uri>', 'Override the configured S3 location')
    .option('--repo-id <id>', 'Publish as this repository ID')
    .option('--store-source', 'Include indexed source files after checking their content hashes')
    .option('--no-scip-guard', 'Allow replacing a SCIP index with a heuristic index')
    .action(async (dir: string | undefined, opts: WriterOptions) => {
      const root = path.resolve(dir ?? '.');
      await publish(root, projectId(root, opts.repoId), opts);
    });

  program.command('pull [id]').description('Refresh from S3 or use the public index in spannercg.json')
    .option('--all', 'Download every repository from S3')
    .option('--s3 <uri>', 'Override the configured S3 location')
    .option('--url <url>', 'Public HTTPS prefix for an anonymous download')
    .action(async (id: string | undefined, opts: { all?: boolean; s3?: string; url?: string }) => {
      if (opts.url !== undefined && (opts.s3 || opts.all)) throw new Error('Use --url separately from --s3 and --all.');
      if (opts.url !== undefined || (!id && !opts.all && !opts.s3)) {
        const { publicConfig, pullPublic } = await import('./public');
        const target = id ? { id, url: opts.url! } : publicConfig();
        reportPull(await pullPublic(target.id, opts.url ?? target.url));
        return;
      }
      await withS3(opts.s3, s3 => pull(s3, id, opts.all));
    });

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
