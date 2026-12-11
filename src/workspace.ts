import { lstat, readdir, readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { resolve, relative, sep, isAbsolute } from 'node:path';

const ignored = new Set(['node_modules', '.git', 'dist', 'coverage', '.env', '.npmrc', '.ssh', '.aws']);
const blocked = (part: string) => ignored.has(part) || (part.startsWith('.env.') && part !== '.env.example');
export class Workspace {
  root: string;
  constructor(root: string) { this.root = resolve(root); }
  async initialize() {
    await mkdir(this.root, { recursive: true });
    const stat = await lstat(this.root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Workspace must be a real directory.');
    this.root = await realpath(this.root);
    if ((await readdir(this.root)).length) throw new Error('Use an empty dedicated workspace. Existing projects are not supported by this MVP.');
  }
  async safe(path = '.', createParents = false): Promise<string> {
    if (typeof path !== 'string' || isAbsolute(path) || path.includes('\\') || path.includes('\0')) throw new Error('Invalid workspace path.');
    const pieces = path.split('/').filter(p => p && p !== '.');
    if (pieces.some(p => p === '..' || blocked(p))) throw new Error('Blocked workspace path.');
    let current = this.root;
    for (let i = 0; i < pieces.length; i++) {
      current = resolve(current, pieces[i]);
      try {
        const stat = await lstat(current);
        if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink > 1)) throw new Error('Unsafe workspace entry.');
        if (i < pieces.length - 1 && !stat.isDirectory()) throw new Error('Parent is not a directory.');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        if (createParents && i < pieces.length - 1) await mkdir(current);
      }
    }
    const rel = relative(this.root, current);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Path escapes workspace.');
    return current;
  }
  async list(path = '.') {
    const base = await this.safe(path);
    const out: string[] = [];
    async function walk(dir: string, depth: number) {
      if (depth > 8 || out.length >= 300) return;
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (out.length >= 300) break;
        if (blocked(entry.name) || entry.isSymbolicLink()) continue;
        const p = resolve(dir, entry.name);
        if (entry.isDirectory()) await walk(p, depth + 1);
        else if (entry.isFile()) out.push(relative(base, p));
      }
    }
    await walk(base, 0);
    return out.sort().join('\n') || '(empty)';
  }
  async read(path: string) {
    const file = await this.safe(path);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 100_000) throw new Error('Not a regular text file within the 100 KB limit.');
    return readFile(file, 'utf8');
  }
  async write(files: { path: string; content: string }[]) {
    if (!Array.isArray(files) || !files.length || files.length > 12) throw new Error('Write requires 1–12 files.');
    for (const file of files) {
      if (!file || typeof file.path !== 'string' || typeof file.content !== 'string' || Buffer.byteLength(file.content) > 100_000) throw new Error('Invalid file or file exceeds 100 KB.');
      const path = await this.safe(file.path, true);
      if (path === this.root) throw new Error('Cannot overwrite workspace directory.');
      await writeFile(path, file.content, 'utf8');
    }
    return `Wrote ${files.length} file(s).`;
  }
}
