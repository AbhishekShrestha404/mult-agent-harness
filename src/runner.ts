import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Check, Runner } from './types.ts';

// The model cannot supply shell commands. Only these fixed commands run.
export class DockerRunner implements Runner {
  private root: string;
  private allowNetwork: boolean;
  constructor(root: string, allowNetwork = false) { this.root = root; this.allowNetwork = allowNetwork; }
  async install(): Promise<Check> {
    if (!this.allowNetwork) return { name: 'install', ok: false, output: 'Dependency installation requires explicit --allow-network.' };
    return this.run('install', ['npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund'], true);
  }
  async check(name: 'test' | 'build' | 'smoke'): Promise<Check> {
    if (!['test', 'build', 'smoke'].includes(name)) throw new Error('Invalid check.');
    return this.run(name, ['npm', 'run', name], false);
  }
  private async run(name: string, cmd: string[], network: boolean): Promise<Check> {
    if (this.root.includes(',')) throw new Error('Workspace path must not contain a comma.');
    const container = `agent-harness-${randomUUID()}`;
    const uid = process.getuid?.(); const gid = process.getgid?.();
    const args = ['run', '--rm', '--name', container, '--pull=never', '--network', network ? 'bridge' : 'none',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--memory', '2g', '--cpus', '2',
      '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m', '-e', 'HOME=/tmp', '-e', 'npm_config_cache=/tmp/npm-cache',
      '--mount', `type=bind,source=${this.root},target=/workspace`, '--workdir', '/workspace',
      ...(uid && gid !== undefined ? ['--user', `${uid}:${gid}`] : []), 'node:22-bookworm', ...cmd];
    return new Promise(resolve => {
      const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let output = ''; let timedOut = false; let done = false;
      const append = (data: Buffer) => { output = (output + data.toString()).slice(-24_000); };
      child.stdout.on('data', append); child.stderr.on('data', append);
      const finish = (ok: boolean, detail = '') => {
        if (done) return; done = true; clearTimeout(timer);
        resolve({ name, ok, output: (output + detail).slice(-24_000) });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        const kill = spawn('docker', ['rm', '-f', container], { stdio: 'ignore' });
        kill.on('error', () => {}); kill.unref();
        child.kill('SIGKILL');
        finish(false, '\nExecution exceeded 180 seconds.');
      }, 180_000);
      child.on('error', e => finish(false, `\nDocker failed to start: ${e.message}`));
      child.on('close', code => finish(code === 0 && !timedOut));
    });
  }
}
