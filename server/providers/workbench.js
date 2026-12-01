import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { defineTool, ok, fail } from '../mcptools.js';
import { redact, secretEnv, SECRET_NAME } from '../secrets.js';

const execute = promisify(execFile);

export function workbenchTool({ workDir, repoDir, signal }) {
  const shape = { script: z.string(), secrets: z.array(z.string().regex(SECRET_NAME)).min(1) };
  return defineTool('run_workbench_script', 'Run a Python or Node script saved directly on this thread’s workbench with the named saved secrets as APP_SECRET_<NAME>. Pass only names. Keep values out of files and output.', shape, async (args) => {
    if (!z.object(shape).safeParse(args).success || repoDir?.()) return fail('Requires a workbench script outside a repo session.');
    const { script, secrets } = args;
    if (!/^[\w -]+\.(?:py|mjs|cjs)$/.test(script)) return fail('Use a .py, .mjs or .cjs filename on the workbench.');
    const file = path.join(workDir, script);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.nlink !== 1) return fail('The script must be a regular workbench file.');
    const env = {};
    for (const [k,v] of Object.entries(process.env)) {
      if (/^(path|systemroot|windir|temp|tmp|tmpdir|lang|lc_all)$/i.test(k)) env[k] = v;
    }
    env.PYTHONPATH = path.join(workDir, 'pylib');
    env.PYTHONIOENCODING = 'utf-8';
    const available = secretEnv();
    const selected = [];
    for (const name of secrets) {
      const key = 'APP_SECRET_' + name.toUpperCase();
      if (!available[key]) return fail('A requested secret is unavailable.');
      env[key] = available[key];
      selected.push(available[key]);
    }
    const python = script.endsWith('.py');
    const executable = python ? (process.platform === 'win32' ? 'python' : 'python3') : process.execPath;
    try {
      const { stdout, stderr } = await execute(executable, [file], { cwd: workDir, env, signal, timeout: 120000, maxBuffer: 1024 * 1024, windowsHide: true });
      let output = redact([stdout, stderr].filter(Boolean).join('\n'));
      for (const value of selected.sort((a,b) => b.length - a.length)) output = output.replaceAll(value, '[redacted]');
      return ok(output || 'Done.');
    } catch {
      return fail('Workbench script failed or exceeded its time or output limit.');
    }
  });
}
