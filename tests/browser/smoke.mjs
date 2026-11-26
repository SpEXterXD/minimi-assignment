/**
 * OPTIONAL real-browser smoke suite (Slice 7 Phase 5). This script is NOT part
 * of `npm install`, `npm run dev`, `npm test` or the build, and never downloads
 * a browser at startup. It requires a developer-installed playwright runtime:
 *
 *   npm i --no-save playwright && npx playwright install chromium
 *   npm run smoke:browser
 *
 * It starts the REAL client (Vite dev server) against the REAL API server
 * (Fastify + the production runner wired to injected model/search fixtures and
 * an isolated temporary SQLite database — no keys, no external calls). Every
 * step exercises actual rendered state through the browser, not fabricated UI
 * data. If the playwright runtime is unavailable, the script reports exactly
 * that and exits — browser QA is never claimed from TypeScript or HTTP inject.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createViteServer } from 'vite';

let playwright = null;
try {
  playwright = await import('playwright');
} catch {
  console.error('BROWSER RUNTIME UNAVAILABLE: the optional playwright package is not installed.');
  console.error('Optional developer setup: npm i --no-save playwright && npx playwright install chromium');
  console.error('Browser QA has NOT been run or claimed.');
  process.exit(2);
}

const results = [];
const step = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} — ${name}${detail.length > 0 ? ` (${detail})` : ''}`);
};

// Isolated fixture server state.
const workDir = mkdtempSync(join(tmpdir(), 'minimi-browser-smoke-'));
process.env.MINIMI_SMOKE = '1';

const [{ AppDatabase }, { runMigrations }, { buildServer }, { loadConfig }, { FixtureModelProvider, FixtureSearchExecutor, makeRunner, okOutcome, SEARCH_BODY, toolCallTurn, textAnswer }] = await Promise.all([
  import('../../src/server/db/database.ts'),
  import('../../src/server/db/migrations.ts'),
  import('../../src/server/app.ts'),
  import('../../src/server/config.ts'),
  import('../../tests/helpers.ts'),
]);

const db = new AppDatabase(join(workDir, 'smoke.sqlite'));
runMigrations(db);

let scriptIndex = 0;
/** Fixture provider that replays a scripted sequence per chat turn. */
const scriptedTurns = [];
const provider = {
  provider: 'gemini',
  model: 'gemini-3.8-flash',
  requests: [],
  async *streamTurn(request) {
      this.requests.push(request);
    const turn = scriptedTurns[Math.min(scriptedTurns.length - 1, scriptIndex)];
    scriptIndex += 1;
    const events = turn ?? textAnswer('Fixture answer.');
    yield* events;
  },
};
// Scripted per PROVIDER CALL (decision and synthesis are separate calls):
// Scripted per PROVIDER CALL (decision and synthesis are separate calls):
// call 0 — turn 1 decision (plain chat)
scriptedTurns.push(textAnswer('A plain fixture answer with a bit of prose.\n\n- **Formatted answer**\n- [Unsafe link](javascript:alert%281%29)\n\n![Remote image](https://evil.example.com/markdown.png)'));
const search = new FixtureSearchExecutor(() => okOutcome('pricing', [
  {
    url: 'https://example.com/pricing',
    content: 'Vendor Alpha at 12 USD per seat per month. <script>window.__pwned = true;</script>',
    title: 'Pricing <img src="https://evil.example.com/track.png" onerror="window.__imgPwned=true"> page',
  },
]));
// calls 1-2 — turn 2 ('Compare Alpha pricing now…', comparison intent):
// decision researches, synthesis returns the structured proposal.
scriptedTurns.push(toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]));
scriptedTurns.push([{ type: 'text_delta', text: JSON.stringify({
  schemaVersion: 1,
  entities: [{
    name: 'Alpha',
    baseline: { value: null, source: 'unknown', evidence: [] },
    current: { value: '12', evidence: [{ kind: 'current-alias', ref: 'S1', passage: 'Vendor Alpha at 12 USD per seat per month', value: '12' }], qualifiers: { currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12 } },
    qualifiers: { currency: 'USD', unit: 'per-seat', billingPeriod: 'monthly', commitmentMonths: 12 },
    proposedOutcome: 'unverified',
  }],
  coverageNotes: 'Current-only row.',
}) }, { type: 'done', finishReason: 'stop' }]);
// call 3 — turn 3 decision ('Another question…')
scriptedTurns.push(textAnswer('Third turn answer.'));;

const runner = makeRunner(db, { provider, search });

// Start the UI first (ephemeral port), then bind the API fixture to it with
// the write-origin policy matching the SAME UI origin.
const vite = await createViteServer({
  root: process.cwd(),
  server: {
    host: '127.0.0.1',
    port: 0,
    strictPort: false,
  },
  logLevel: 'error',
});
await vite.listen();
const webUrl = vite.resolvedUrls.local[0];
const webPort = new URL(webUrl).port;
const api = buildServer({ config: loadConfig({ GEMINI_API_KEY: '', TAVILY_API_KEY: '', PORT: webPort }), db, runner });
await api.listen({ host: '127.0.0.1', port: 0 });
const apiPort = api.server.address().port;
await vite.close();
// Re-open vite with the proxy now that the API port is known.
const viteWithProxy = await createViteServer({
  root: process.cwd(),
  server: {
    host: '127.0.0.1',
    port: webPort,
    strictPort: true,
    proxy: { '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false } },
  },
  logLevel: 'error',
});
await viteWithProxy.listen();
const finalUrl = viteWithProxy.resolvedUrls.local[0];

const browser = await playwright.chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error)));
// Network observation starts BEFORE any navigation (Slice 8 Phase 1): a
// request-level assertion can prove an injected remote resource was never
// fetched, which page-global flags alone cannot.
const requestsMade = [];
page.on('request', (request) => requestsMade.push(request.url()));

async function send(text) {
  await page.fill('textarea', text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

// The write-route origin policy accepts the loopback UI origin for the
// configured UI port; the smoke Vite server picked an ephemeral port, so the
// fixture config binds the SAME origin set. (Real dev setup: PORT=3000.)

try {
  // First navigation can trigger a Vite dependency-optimization full reload;
  // warm up once so the smoke steps run against a stable page.
  await page.goto(finalUrl, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });

  // Step 1: no-key startup — honest notice, usable page.
  await page.goto(finalUrl, { waitUntil: 'networkidle' });
  const noticeVisible = await page.locator('.notice').count();
  const composerVisible = await page.locator('textarea').count();
  step('no-key startup notice + usable composer', noticeVisible > 0 && composerVisible > 0);

  await page.getByRole('button', { name: 'Recall yesterday’s questions' }).click();
  step('suggested question prefills and focuses the composer', await page.locator('textarea').inputValue() === 'What did I ask you yesterday?' &&
    await page.locator('textarea').evaluate((input) => document.activeElement === input));

  // Step 2: fixture chat — streamed prose, completion.
  const composer = page.getByRole('textbox', { name: 'Message Minimi' });
  await composer.fill('');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('Enter a message to send.').waitFor({ state: 'visible' });
  step('empty submit shows inline feedback and focuses the message', await composer.evaluate((input) => document.activeElement === input));
  await composer.fill('Hello there');
  await composer.press('Enter');
  step('Enter inserts a line and keeps the draft', (await composer.inputValue()) === 'Hello there\n');
  await composer.press('Control+Enter');
  await page.waitForSelector('text=A plain fixture answer', { timeout: 15000 });
  step('fixture chat streams prose to the rendered page', true);
  await page.locator('.formatted-message strong').filter({ hasText: 'Formatted answer' }).waitFor({ timeout: 15000 });
  step('Markdown formats answers and blocks active links and remote images',
    await page.getByRole('link', { name: 'Unsafe link' }).count() === 0 &&
    await page.locator('.formatted-message img').count() === 0);

  // Step 3: structured comparison — validated rows, no raw JSON flash, sources inspect.
    await send('Compare Alpha pricing now for 20 seats');
  await page.waitForSelector('.comparison-table', { timeout: 15000 });
  const rawJsonVisible = (await page.content()).includes('coverageNotes');
  const comparisonRows = await page.locator('.comparison-table tbody tr').count();
  const sourceLinks = await page.locator('.sources a').count();
  step('comparison renders validated rows only (no raw JSON)', comparisonRows > 0 && !rawJsonVisible);
  step('sources render as safe links', sourceLinks > 0);

  // Step 4: reload — conversation + validated results persist.
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  const persistedComparison = await page.locator('.comparison-table tbody tr').count();
  const persistedMessage = (await page.content()).includes('Validated comparison');
  step('reload restores conversation and validated results', persistedComparison > 0 && persistedMessage);
  // Retained visual evidence of the populated comparison/sources view.
  await page.screenshot({ path: join('tests/browser/artifacts', 'comparison-desktop.png'), fullPage: true });

  // Step 5: Stop during genuinely pending prose.
  let releaseStop = null;
  const stopHold = new Promise((resolve) => { releaseStop = resolve; });
  const stopScripted = [...scriptedTurns];
  // Direct answers buffer until the terminal gate (Slice 3 design), so the
  // stop turn goes through search: prose streams during SYNTHESIS.
  scriptedTurns.length = 0;
  scriptIndex = 0; // the stop turn's scripts are per-call from here
  scriptedTurns.push(toolCallTurn([{ id: 'c1', args: SEARCH_BODY }]));
  scriptedTurns.push((async function* () {
    yield { type: 'text_delta', text: 'Answer streaming slowly… ' };
    await stopHold;
    yield { type: 'done', finishReason: 'stop' };
  })());
  await send('Question that will be stopped');
  await page.waitForSelector('text=Answer streaming slowly', { timeout: 15000 });
  await page.click('button:has-text("Stop")');
  releaseStop?.();
  await page.waitForSelector('text=stopped — partial output kept', { timeout: 15000 });
  const stoppedVisible = (await page.content()).includes('Answer streaming slowly');
  step('Stop during pending prose keeps the incomplete answer visible', stoppedVisible);
  scriptedTurns.length = 0;
  scriptIndex = 0;
  scriptedTurns.push(textAnswer('Third turn answer.'));

  // Step 6: malicious content is inert AT RENDER TIME with request-level proof.
  const evilRequests = requestsMade.filter((url) => url.includes('evil.example.com'));
  const pwned = await page.evaluate(() => ({
    script: window.__pwned === true,
    img: window.__imgPwned === true,
  }));
  step('malicious source title/content does not execute', !pwned.script && !pwned.img, JSON.stringify(pwned));
  step('injected remote image was never fetched (request-level)', evilRequests.length === 0, `${evilRequests.length} evil requests`);
  step('no page script errors during the run', pageErrors.length === 0, pageErrors.join('; ').slice(0, 200));

  // Step 7: new/select conversation — no stale overwrite.
  await page.click('button:has-text("New conversation")');
  const cleared = (await page.locator('.message').count()) === 0;
  await send('Another question for the new conversation');
  await page.waitForSelector('text=Third turn answer.', { timeout: 15000 });
  step('new conversation isolates context and accepts a new turn', cleared);
  const originalLink = page.getByRole('link', { name: /Hello there/ });
  const currentLink = page.getByRole('link', { name: /Another question for the new conversation/ });
  await currentLink.waitFor({ state: 'visible' });
  const currentHref = await currentLink.getAttribute('href');
  await originalLink.click();
  await page.locator('.comparison-table').waitFor({ state: 'visible' });
  await page.goBack();
  await page.getByText('Third turn answer.', { exact: true }).waitFor({ state: 'visible' });
  step('history links and Back restore the right conversation', new URL(page.url()).search === new URL(currentHref, finalUrl).search);


  // Step 8: delete conversation + delete all — no resurrection after reload.
  const delResponse = await page.evaluate(async () => {
    const response = await fetch('/api/conversations', { headers: { accept: 'application/json' } });
    return (await response.json()).conversations.map((entry) => entry.conversationId);
  });
  const activeBeforeDelete = await page.evaluate(() => localStorage.getItem('minimi.conversationId'));
  await page.getByRole('button', { name: 'Delete conversation: Hello there', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete conversation', exact: true }).click();
  await page.waitForTimeout(500);
  const afterDelete = await page.evaluate(async () => {
    const response = await fetch('/api/conversations', { headers: { accept: 'application/json' } });
    const data = await response.json();
    return data.conversations.length;
  });
  await page.reload({ waitUntil: 'networkidle' });
  // Two conversations existed; exactly one was deleted.
  const activeAfterDelete = await page.evaluate(() => localStorage.getItem('minimi.conversationId'));
  step('deleting another conversation keeps the active one selected',
    afterDelete === delResponse.length - 1 && activeBeforeDelete !== null && activeAfterDelete === activeBeforeDelete);
  await page.getByRole('button', { name: 'Delete all local data', exact: true }).click();
  await page.click('button:has-text("Confirm delete all local data")');
  await page.waitForTimeout(300);
  const afterDeleteAll = await page.evaluate(async () => {
    const response = await fetch('/api/health', { headers: { accept: 'application/json' } });
    const data = await response.json();
    return data.db.messages;
  });
  step('delete all clears stored messages', afterDeleteAll === 0);

  // Retained visual evidence of the final (cleared) state.
  await page.screenshot({ path: join('tests/browser/artifacts', 'after-delete-all.png'), fullPage: true });
  for (const width of [1440, 1024, 768, 390]) {
    await page.setViewportSize({ width, height: 844 });
    step(`notebook, prompt list, and composer fit at ${width}px`, await page.evaluate(() => {
      const viewport = document.documentElement;
      return viewport.scrollWidth === window.innerWidth &&
        [...document.querySelectorAll('.welcome, .prompt-index, .composer')].every((element) => {
          const bounds = element.getBoundingClientRect();
          return bounds.width > 0 && bounds.left >= 0 && bounds.right <= window.innerWidth && bounds.bottom <= window.innerHeight;
        });
    }));
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: 'Open history' }).click();
  const drawer = page.getByRole('dialog', { name: 'Conversation history' });
  await drawer.waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  step('mobile history opens and closes with Escape under reduced motion',
    await page.getByRole('button', { name: 'Open history' }).getAttribute('aria-expanded') === 'false');
  step('the narrow layout fits the viewport',
    await page.evaluate(() => document.documentElement.scrollWidth === window.innerWidth));
  await page.screenshot({ path: join('tests/browser/artifacts', 'final-narrow.png'), fullPage: true });
  console.log('screenshots retained under tests/browser/artifacts/');
} catch (error) {
  step('smoke flow completed without an unexpected error', false, String(error).slice(0, 300));
} finally {
  await browser.close();
  await viteWithProxy.close();
  await api.close();
  db.close();
  rmSync(workDir, { recursive: true, force: true });
}

const failed = results.filter((entry) => !entry.ok);
console.log(`\nBrowser smoke: ${results.length - failed.length}/${results.length} steps passed`);
if (failed.length > 0) process.exit(1);
