/**
 * Bounded live capability/evaluation runner (Slice 8 Phase 3, completed per
 * the final delivery review). DRY-RUN by default and NEVER self-enabled by
 * the presence of keys: live inference/search require EXPLICIT operator
 * opt-in via MINIMI_LIVE_OPTIN=1 plus free/no-billing credentials. Key
 * presence does NOT establish billing eligibility.
 *
 * Execution order: capability gate (plain text turn → REAL provider web_search
 * tool round trip through the real search executor → structured-output
 * validation against the comparison schema) and then the selected
 * live-eligible cases (synthetic declared-history recall and real
 * current-only research with honest unknown baselines). Whole-run budgets —
 * model HTTP attempts, search queries, wall-clock time — are enforced BEFORE
 * each dispatch through a shared abort signal; a failed capability probe
 * blocks dependent cases; failures produce a nonzero exit code; cleanup runs
 * in a finally around the whole execution.
 *
 * Usage (PowerShell, tested platform):
 *   $env:MINIMI_LIVE_OPTIN = "1"; npm run evaluate:live
 *   $env:MINIMI_LIVE_OPTIN = "1"; npm run evaluate:live -- --cases=O1,O3
 * Usage (bash/zsh):
 *   MINIMI_LIVE_OPTIN=1 npm run evaluate:live
 *   MINIMI_LIVE_OPTIN=1 npm run evaluate:live -- --cases=O1,O3
 * Both `--cases=A,B` and `--cases A,B` forms are accepted; unknown or empty
 * selections are rejected before any dispatch.
 *
 * The executor itself is injectable and proven offline with scripted
 * adapters in tests/evaluation/live-runner.test.ts. Simulated tool results
 * there are labeled capability simulations; a real end-to-end search check
 * uses the real search executor only when the operator opts in.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppDatabase } from '../src/server/db/database.ts';
import { runMigrations } from '../src/server/db/migrations.ts';
import { loadConfig, loadEnvFileSafe } from '../src/server/config.ts';
import { GeminiOpenAITransport } from '../src/providers/gemini-openai.ts';
import { TavilySearchExecutor } from '../src/server/search/tavily.ts';
import { systemClock } from '../src/server/clock.ts';
import { CASE_CATALOG, LIVE_ELIGIBLE_IDS, parseCaseArgs, validateSelection, executeLiveEvaluation } from '../tests/evaluation/catalog.ts';

const OPTIN = process.env.MINIMI_LIVE_OPTIN === '1';
const parsedArgs = parseCaseArgs(process.argv.slice(2));
const selection = validateSelection(parsedArgs.raw.length > 0 ? parsedArgs.raw : ['O1', 'O3']);

loadEnvFileSafe();
let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error('Configuration error:', error instanceof Error ? error.message : String(error));
  process.exit(1);
}

console.log('=== Minimi live evaluation ===');
console.log(`Opt-in: ${OPTIN ? 'GRANTED (MINIMI_LIVE_OPTIN=1)' : 'NOT granted — DRY RUN (no network calls)'}`);
console.log(`Provider: ${config.modelProvider}/${config.geminiModel} (allowlist-gated); search: ${config.searchProvider}`);
console.log(`Keys present: gemini=${config.keys.gemini} tavily=${config.keys.tavily} (presence is NOT billing eligibility)`);
console.log(`Fallback: ${config.fallbackProvider} (ready: ${config.fallbackReady}); default-free route, no paid substitution`);
console.log('Planned execution order:');
console.log('  1. capability gate: plain text turn');
console.log('  2. capability gate: REAL provider web_search tool round trip (real search executor)');
console.log('  3. capability gate: structured-output validation (real saved search evidence)');
console.log(`  4. selected live-eligible cases: ${selection.valid.join(', ') || '(none)'}`);
console.log('Whole-run budgets (enforced BEFORE each dispatch via a shared abort signal):');
console.log('  model HTTP attempts <= 9 (3 per turn across up to 5 turns: 3 capability-gate + up to 2 selected)');
console.log('  searches <= 6; wall clock <= 180000ms');
// Reject known-but-not-live-eligible selections BEFORE the capability gate:
// do not consume free-tier quota discovering what the catalog already knows.
const notLive = selection.valid.filter((id) => !LIVE_ELIGIBLE_IDS.includes(id));
if (notLive.length > 0) {
  console.error(`Selection error: case(s) ${notLive.join(', ')} are not live-eligible (fixture-only). Available live cases: ${LIVE_ELIGIBLE_IDS.join(', ')}.`);
  process.exit(1);
}
if (parsedArgs.error !== null) {
  console.error(`Selection error: ${parsedArgs.error}`);
  process.exit(1);
}
if (selection.error !== null) {
  console.error(`Selection error: ${selection.error}`);
  process.exit(1);
}
if (selection.unknown.length > 0) {
  console.error(`Selection error: unknown case id(s) ${selection.unknown.join(', ')}`);
  process.exit(1);
}

if (!OPTIN) {
  console.log('\nDry run complete — no inference or search performed.');
  console.log('PowerShell opt-in:  $env:MINIMI_LIVE_OPTIN = "1"; npm run evaluate:live');
  console.log('bash/zsh opt-in:   MINIMI_LIVE_OPTIN=1 npm run evaluate:live');
  console.log('Live capability/quality results remain PENDING until an opted-in run is recorded.');
  process.exit(0);
}

if (!config.keys.gemini || !config.keys.tavily) {
  console.error('\nOpt-in granted but keys are missing. Configure free/no-billing GEMINI_API_KEY and TAVILY_API_KEY and retry.');
  process.exit(1);
}

// Execute with REAL providers; the injectable executor keeps this path
// identical to the offline-proven one.
const workDir = mkdtempSync(join(tmpdir(), 'minimi-live-'));
let db = null;
let outcome = null;
try {
  db = new AppDatabase(join(workDir, 'live.sqlite'));
  runMigrations(db);
  outcome = await executeLiveEvaluation({
    db,
    provider: () => new GeminiOpenAITransport({ apiKey: process.env.GEMINI_API_KEY ?? '', model: config.geminiModel }),
    search: () => new TavilySearchExecutor(process.env.TAVILY_API_KEY ?? ''),
    clock: systemClock,
    model: config.geminiModel,
    maxModelAttempts: config.maxModelAttempts,
    maxSearchQueries: config.maxSearchQueries,
    turnDeadlineMs: config.turnDeadlineMs,
    maxProviderRetryWaitMs: config.maxProviderRetryWaitMs,
    budgets: {
      maxModelRequestsTotal: 9,
      maxSearchQueriesTotal: 6,
      runWallClockMs: 180000,
    },
  }, selection.valid);

  console.log('\n=== Live results (per case) ===');
  for (const result of outcome.results) {
    console.log(`${result.passed ? 'PASS' : 'FAIL'} ${result.id}: ${result.detail} [modelRequests=${result.modelRequests}, searchQueries=${result.searchQueries}, verification=${result.verification ?? '—'}]`);
  }
  console.log(`Capability: text=${outcome.capability.text} toolRoundTrip=${outcome.capability.toolRoundTrip} structured=${outcome.capability.structured}`);
  console.log(`Dispatched: modelRequests=${outcome.dispatched.modelRequests} searchQueries=${outcome.dispatched.searchQueries}`);
  if (outcome.abortedReason !== null) console.log(`Aborted: ${outcome.abortedReason}`);
  console.log('\nNOTE: a handful of observations is not p95 evidence; per-case request/query counts above are individual samples.');
  console.log('Live quality/quotas for YOUR account remain unverified beyond these samples.');
  // Set the exit code WITHOUT calling process.exit() so the finally block
  // still runs and closes/removes the temporary resources.
  if (outcome.exitCode !== 0) process.exitCode = 1;
} catch (error) {
  console.error('Live evaluation failed:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  if (db !== null) db.close();
  rmSync(workDir, { recursive: true, force: true });
}
