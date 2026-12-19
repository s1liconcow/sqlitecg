import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export function sqliteHome(): string {
  if (process.env.SQLITECG_HOME) return path.resolve(process.env.SQLITECG_HOME);
  const base = process.env.XDG_DATA_HOME || process.env.XDG_CONFIG_HOME || process.env.LOCALAPPDATA;
  if (base) return path.resolve(base, 'sqlitecg');
  // Some coding harnesses give us a read-only home and a private writable tmp.
  try {
    fs.accessSync(os.homedir(), fs.constants.W_OK);
  } catch {
    if (process.getuid) {
      const dir = path.join(os.tmpdir(), 'sqlitecg-' + process.getuid());
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
        throw new Error('Unsafe temporary directory. Set SQLITECG_HOME to a private writable directory.');
      }
      return dir;
    }
  }
  return path.join(os.homedir(), '.local', 'share', 'sqlitecg');
}
