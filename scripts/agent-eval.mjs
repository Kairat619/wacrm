// Runs the AI agent evaluation CLI (src/lib/ai/agent/eval/cli.ts).
// Bundles it like the worker (so `@/` imports resolve), loads .env.local
// into the environment, then runs it with the given arguments:
//
//   npm run agent-eval -- dataset --account <uuid>
//   npm run agent-eval -- run --targets anthropic:claude-opus-5-5@low --dry-run
//   npm run agent-eval -- report
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const outfile = resolve(root, 'build/eval/agent-eval.cjs');

await build({
  entryPoints: [resolve(root, 'src/lib/ai/agent/eval/cli.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  tsconfig: resolve(root, 'tsconfig.json'),
  alias: { '@app-messages': resolve(root, 'src/messages/en.json') },
  logLevel: 'warning',
});

const env = { ...process.env };
const envFile = resolve(root, '.env.local');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && env[m[1]] === undefined)
      env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

const result = spawnSync(
  process.execPath,
  [outfile, ...process.argv.slice(2)],
  {
    cwd: root,
    env,
    stdio: 'inherit',
  }
);
process.exit(result.status ?? 1);
