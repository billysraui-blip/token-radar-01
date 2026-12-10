// Token launch radar — entrypoint for token-radar-01 (Node 22, stdlib only).
//
// Reads the sealed snapshot from $MAKEFUN_INPUT_DIR (or --input), scores it with
// the ridge value model and the logistic odds model in lib/model.ts and
// lib/odds.ts, and writes the ranked board to $MAKEFUN_OUTPUT_DIR: board.json,
// data.js (window.RADAR), the dashboard/ and screenshots/ trees, and
// dossier.json via the vendored make.fun library.
//
// No network, no clock, no randomness: the only date used is the snapshot's own
// as_of, so two runs on the same input write byte-identical output. A snapshot
// with corrupt rows is scored with those rows skipped and counted, never a crash;
// a board the gate would refuse stops the run with exit 1 before anything is
// written. Run locally as:
//   mkdir -p /tmp/radar-out && MAKEFUN_OUTPUT_DIR=/tmp/radar-out node main.ts --input <snapshot.json>

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot, SnapshotError } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The dossier text cap the gate's dossier_matches row is built with. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };

/** --name <value> (or --name=<value>) out of the arguments, else the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', process.env.MAKEFUN_INPUT_DIR ?? '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or set MAKEFUN_INPUT_DIR\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

let snapshot;
try {
  snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
} catch (err) {
  if (err instanceof SnapshotError) {
    process.stderr.write(`token radar: ${err.message}\n`);
    process.exit(2);
  }
  throw err;
}

const { board, radar, validation, value, oddsValidation } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
try {
  chmodSync(out, 0o755);
} catch {
  // The grader's /output is writable but owned by the harness, not by this
  // process, so chmod on it fails EPERM for a non-owner — that killed v1.2's
  // dev run (exit 1) even though every file inside is written by us and
  // chmod'd by us below. The directory's mode is the harness's business and
  // does not affect the output, so a failed chmod here is not fatal.
}
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board, summary: radar.selection, model: radar.ols, validation, economics: radar.economics, value: radar.value, odds: radar.odds, integrity: radar.integrity })}\n`);
chmodSync(join(out, 'board.json'), 0o644);
writeFileSync(join(out, 'data.js'), dataScript(radar));
chmodSync(join(out, 'data.js'), 0o644);

/** Copy a directory tree of regular files into `to`, skipping dot names. Returns the files copied. */
function copyTree(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  const copied: string[] = [];
  const walk = (srcDir: string, dstDir: string): void => {
    mkdirSync(dstDir, { recursive: true });
    chmodSync(dstDir, 0o755);
    for (const name of readdirSync(srcDir)) {
      if (name.startsWith('.')) continue;
      const src = join(srcDir, name);
      const dst = join(dstDir, name);
      const st = statSync(src);
      if (st.isDirectory()) walk(src, dst);
      else if (st.isFile()) {
        copyFileSync(src, dst);
        // Files copied from read-only /bot carry its read-only mode; the
        // output tree must be plain 0644 files, whatever the umask is.
        chmodSync(dst, 0o644);
        copied.push(name);
      }
    }
  };
  walk(from, to);
  return copied;
}

const dashFiles = copyTree(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyTree(join(here, 'screenshots'), join(out, 'screenshots'));

// The dossier is built from the dashboard and its screenshots, so it is written
// only when both are present in this repository (the dashboard builder lands
// them separately). Skipping it is a warning, not a failure: the board and the
// data are complete either way, and the gate's dossier row is checked once the
// dashboard and screenshots exist.
if (dashFiles.length > 0 && shots.length > 0) {
  try {
    const dossierBytes = buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: DASHBOARD_CAPS });
    // Truncation guard: buildDossier silently cuts dashboard source at the
    // text cap, so a dossier that hit the cap (or carries the cut marker) is
    // a failed build, not a shippable one. Fails before anything is written.
    const dossierText = JSON.parse(new TextDecoder('utf-8').decode(dossierBytes)).text;
    if (Buffer.byteLength(dossierText, 'utf8') >= TEXT_MAX_BYTES || dossierText.includes('[Cut at')) {
      process.stderr.write(`token radar: dossier text hit the ${TEXT_MAX_BYTES} B cap (truncated): trim dashboard source and rerun\n`);
      process.exit(1);
    }
    writeFileSync(join(out, 'dossier.json'), dossierBytes);
    chmodSync(join(out, 'dossier.json'), 0o644);
  } catch (err) {
    process.stderr.write(`token radar: dossier failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
} else {
  process.stderr.write(
    `token radar: warning: dossier.json skipped (${dashFiles.length} dashboard files, ${shots.length} screenshots copied): ` +
      'add dashboard/ and screenshots/ to the repository and rerun to write it\n',
  );
}

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols read (${snapshot.audit.duplicates} duplicates, ` +
    `${snapshot.audit.invalid_tvl} invalid TVL, ${snapshot.audit.invalid_rows} invalid rows skipped), ` +
    `${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored ` +
    `(${radar.early_size} early, ${radar.live_size} live set aside)\n` +
    `token radar: ${value.model} R2 ${radar.ols.r2} on ${radar.ols.peer_count} peers, residual SD ${radar.ols.resid_sd} log10` +
    ` (OLS LOO miss x${value.loo_median_miss} vs ridge x${value.ridge.loo_median_miss}; rolling WF OLS x${value.wf_rolling_median_miss ?? 'n/a'} vs ridge x${value.ridge.wf_rolling_median_miss ?? 'n/a'}: ${value.model} ships)\n` +
    `token radar: LOO median miss x${validation.loo.median_miss_factor} (mean log error ${validation.loo.mean_abs_log10_error}), ` +
    `walk-forward median miss x${validation.walk_forward.median_miss_factor ?? 'n/a'}, ` +
    `rolling 5-cut walk-forward median miss x${validation.walk_forward_rolling.pooled_median_miss_factor ?? 'n/a'} (n=${validation.walk_forward_rolling.pooled_n}), ` +
    `range honesty ${validation.range_honesty.in_range}/${validation.range_honesty.n} (${validation.range_honesty.pct_in_range}%), ` +
    `terms kept ${validation.terms.kept.length}/${validation.terms.total}\n` +
    `token radar: empirical range P10 ${value.range.p10} / P25 ${value.range.p25} / P75 ${value.range.p75} / P90 ${value.range.p90} log10, ` +
    `coverage P25-75 ${value.coverage.p25_75}% / P10-90 ${value.coverage.p10_90}%\n` +
    `token radar: odds stage ${oddsValidation.shipped_stage} on ${oddsValidation.peer_count} peers, ` +
    `AUC OOF ${oddsValidation.auc_oof}, Brier OOF ${oddsValidation.brier_oof}, Brier WF ${oddsValidation.brier_wf} (AUC ${oddsValidation.wf_auc}), ` +
    `rolling WF Brier ${oddsValidation.brier_wf_rolling} (AUC ${oddsValidation.auc_wf_rolling})\n` +
    `token radar: verdicts FARM ${radar.economics.verdict_counts.FARM} / MARGINAL ${radar.economics.verdict_counts.MARGINAL} / SKIP ${radar.economics.verdict_counts.SKIP}` +
    ` (top 10: FARM ${radar.economics.verdict_top10.FARM} / MARGINAL ${radar.economics.verdict_top10.MARGINAL} / SKIP ${radar.economics.verdict_top10.SKIP})` +
    `, total implied $${radar.integrity.total_implied.toLocaleString('en-US')}, checksum ${radar.integrity.checksum}\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')} ` +
    `(${dashFiles.length} files), ${join(out, 'screenshots')} (${shots.length} images)` +
    `${dashFiles.length > 0 && shots.length > 0 ? ` and ${join(out, 'dossier.json')}` : ''}\n`,
);
