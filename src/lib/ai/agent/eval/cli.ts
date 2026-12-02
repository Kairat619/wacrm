import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { createOpenAiTranscriber } from '../transcribe';
import { buildEvalCases, type EvalCase } from './dataset';
import {
  estimateCostUsd,
  parseTargets,
  runEval,
  type EvalRecord,
} from './runner';
import { passesPriceGate, summarize, summaryMarkdown } from './scoring';

/**
 * AI agent evaluation CLI (Phase 5). Run with `npm run agent-eval -- <cmd>`.
 *
 *   dataset --account <uuid> [--days 60] [--limit 200] [--out eval-data/cases.jsonl]
 *   run     --targets anthropic:claude-opus-5-5@low,openai:<model>
 *           [--cases eval-data/cases.jsonl] [--set <name>] [--concurrency 2]
 *           [--limit N] [--dry-run] [--out eval-data/records.jsonl]
 *   report  [--cases eval-data/cases.jsonl] [--records eval-data/records.jsonl]
 *           [--out eval-data/report.md]
 *
 * Needs NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (read from
 * .env.local) and, for `run`, ANTHROPIC_API_KEY and/or OPENAI_API_KEY.
 * `run` calls real models and costs money: use --dry-run first.
 * Files under eval-data/ contain customer messages; keep them out of git.
 */

function flags(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[a.slice(2)] = next;
      i++;
    } else out[a.slice(2)] = true;
  }
  return out;
}

const str = (
  f: Record<string, string | true>,
  k: string,
  d?: string
): string => {
  const v = f[k];
  if (typeof v === 'string') return v;
  if (d !== undefined) return d;
  throw new Error(`--${k} is required`);
};

function readJsonl<T>(path: string): T[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);
}

function db() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key)
    throw new Error(
      'NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required'
    );
  return createClient(url, key, { auth: { persistSession: false } });
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const f = flags(rest);

  if (cmd === 'dataset') {
    const out = str(f, 'out', 'eval-data/cases.jsonl');
    const cases = await buildEvalCases(db(), {
      accountId: str(f, 'account'),
      days: Number(str(f, 'days', '60')),
      limit: Number(str(f, 'limit', '200')),
    });
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, cases.map((c) => JSON.stringify(c)).join('\n') + '\n');
    const count = (k: keyof EvalCase, v: string) =>
      cases.filter((c) => c[k] === v).length;
    console.log(
      `${cases.length} cases → ${out}\n` +
        `kind: text ${count('kind', 'text')}, image ${count('kind', 'image')}, voice ${count('kind', 'voice')}\n` +
        `language: kk ${count('language', 'kk')}, ru ${count('language', 'ru')}, en ${count('language', 'en')}, mixed ${count('language', 'mixed')}, unknown ${count('language', 'unknown')}`
    );
    return;
  }

  if (cmd === 'run') {
    let cases = readJsonl<EvalCase>(str(f, 'cases', 'eval-data/cases.jsonl'));
    if (typeof f.limit === 'string') cases = cases.slice(0, Number(f.limit));
    const targets = parseTargets(str(f, 'targets'), {
      anthropic: process.env.ANTHROPIC_API_KEY,
      openai: process.env.OPENAI_API_KEY,
    });
    const est = estimateCostUsd(cases.length, targets);
    console.log(
      `${cases.length} cases × ${targets.length} targets = ${cases.length * targets.length} runs`
    );
    for (const t of est.perTarget) {
      console.log(
        `  ${t.label}: ~$${t.usd === null ? '? (price unknown; set AI_AGENT_MODEL_PRICES)' : t.usd.toFixed(2)}`
      );
    }
    console.log(
      `  estimated total: ${est.totalUsd === null ? 'unknown' : `~$${est.totalUsd.toFixed(2)}`} (rough; real usage is logged per run)`
    );
    if (f['dry-run']) return;

    const out = str(f, 'out', 'eval-data/records.jsonl');
    mkdirSync(dirname(out), { recursive: true });
    const set = str(
      f,
      'set',
      `eval-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}`
    );
    const transcribe = process.env.OPENAI_API_KEY
      ? createOpenAiTranscriber({
          apiKey: process.env.OPENAI_API_KEY,
          timeoutMs: 60_000,
        })
      : undefined;
    let done = 0;
    const total = cases.length * targets.length;
    await runEval({
      db: db(),
      cases,
      targets,
      evalSet: set,
      concurrency: Number(str(f, 'concurrency', '2')),
      deps: transcribe ? { transcribe } : {},
      onRecord: (r) => {
        appendFileSync(out, JSON.stringify(r) + '\n');
        done += 1;
        process.stdout.write(
          `\r${done}/${total} ${r.score.target} ${r.score.outcome}        `
        );
      },
    });
    console.log(`\nrecords → ${out} (eval set "${set}")`);
    return;
  }

  if (cmd === 'report') {
    const cases = new Map(
      readJsonl<EvalCase>(str(f, 'cases', 'eval-data/cases.jsonl')).map((c) => [
        c.id,
        c,
      ])
    );
    const records = readJsonl<EvalRecord>(
      str(f, 'records', 'eval-data/records.jsonl')
    );
    const scores = records.map((r) => r.score);
    const rows = summarize(scores);
    const lines = [
      '# AI agent evaluation report',
      '',
      `Generated ${new Date().toISOString()} · ${cases.size} cases · ${records.length} runs`,
      '',
      summaryMarkdown(rows),
      '',
      '**Price gate (plan §14, must be 100% before any live sending):** ' +
        rows
          .map(
            (r) =>
              `${r.target}: ${passesPriceGate(scores, r.target) ? 'pass' : 'FAIL'}`
          )
          .join(' · '),
      '',
      '## Side by side (first 50 cases)',
      '',
    ];
    const byCase = new Map<string, EvalRecord[]>();
    for (const r of records)
      byCase.set(r.score.caseId, [...(byCase.get(r.score.caseId) ?? []), r]);
    for (const [caseId, recs] of [...byCase].slice(0, 50)) {
      const c = cases.get(caseId);
      lines.push(
        `### ${caseId}`,
        '',
        `Kind ${c?.kind ?? '?'} · language ${c?.language ?? '?'}`,
        ''
      );
      lines.push(`**Rep replied:** ${c?.reference ?? '—'}`, '');
      for (const r of recs) {
        const flags = [
          r.score.outcome,
          r.score.pricesGrounded ? '' : 'UNVERIFIED PRICE',
          r.detail ?? '',
        ]
          .filter(Boolean)
          .join(' · ');
        lines.push(
          `**${r.score.target}** (${flags}): ${r.draftText ?? '—'}`,
          ''
        );
      }
    }
    const out = str(f, 'out', 'eval-data/report.md');
    writeFileSync(out, lines.join('\n'));
    console.log(summaryMarkdown(rows));
    console.log(`\nreport → ${out}`);
    return;
  }

  console.log(
    'usage: npm run agent-eval -- <dataset|run|report> [flags] (see src/lib/ai/agent/eval/cli.ts)'
  );
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
