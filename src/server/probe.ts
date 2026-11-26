import { getAllowedModelEntry } from '../providers/model-allowlist.ts';
import { probePrerequisites, runCapabilityProbe } from '../providers/probe.ts';
import { loadConfig, loadEnvFileSafe } from './config.ts';

async function main(): Promise<void> {
  loadEnvFileSafe();

  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    console.error(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  const guard = probePrerequisites(config);
  if (guard !== null) {
    console.error(guard);
    process.exitCode = 1;
    return;
  }

  const entry = getAllowedModelEntry('gemini', config.geminiModel);
  console.log('Gemini capability probe — transport: Google OpenAI-compatible Chat Completions');
  console.log(
    `Model: ${config.geminiModel} (allowlist: ${entry?.verification.status ?? 'unknown'}, checked ${entry?.verification.checkedOn ?? 'unknown'})`,
  );
  console.log(`Verification source: ${entry?.verification.sourceUrl ?? '(none)'}`);
  console.log(
    'Reminder: free-tier eligibility is per project/account — confirm your active limits in AI Studio before relying on results. Credentials are never printed.',
  );
  console.log('');

  const report = await runCapabilityProbe({
    apiKey: process.env.GEMINI_API_KEY as string,
    model: config.geminiModel,
    freeOnly: config.freeOnly,
  });

  for (const step of report.steps) {
    console.log(`[${step.status.toUpperCase()}] ${step.step} (${step.durationMs ?? '?'} ms) — ${step.detail}`);
    if (Object.keys(step.observed).length > 0) {
      console.log(`    observed: ${JSON.stringify(step.observed)}`);
    }
  }
  console.log('');
  console.log(`Requests dispatched: ${report.requestsMade} (probe budget: at most ${report.maxRequests})`);
  console.log(
    report.passed
      ? 'Probe PASSED — under these fixtures the transport passed the completion gate and schema checks. This does NOT prove account eligibility or live free-tier behavior.'
      : 'Probe DID NOT PASS — see the failing steps above; live integration stays pending.',
  );
  process.exitCode = report.passed ? 0 : 1;
}

void main().catch((error) => {
  console.error(`Probe failed to run: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
