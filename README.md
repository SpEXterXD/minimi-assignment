# Minimi

Minimi is a local research chat. It remembers what you asked and when, searches the web for current facts, and shows the sources behind its answers.

## Run locally

Use Node.js 26.13.0 or newer on the 26.x line. Setup was verified on Windows 11 with Node.js 26.13.0 and npm 11.20.0.

1. Run `npm install`.
2. Copy `.env.example` to `.env`. Set `GEMINI_API_KEY` using a [free Google AI Studio project](https://aistudio.google.com/apikey) and `TAVILY_API_KEY` using a [free Tavily account](https://app.tavily.com). Groq is optional and disabled by default.
3. Run `npm run dev` and open [http://127.0.0.1:3000](http://127.0.0.1:3000).

Vite serves the UI on port 3000 and proxies API requests to Fastify on port 3001. If either port is occupied, change `PORT` or `API_PORT` in `.env` and restart. The app starts without keys and can display saved conversations. Live chat needs a Gemini key and web search also needs a Tavily key.

## Try a follow-up

Ask Minimi to shortlist five CRMs for a 20-person team. Start another conversation and ask, “What did we shortlist today, and has anything changed?” Minimi can retrieve the original exchange across conversations. If it lacks the earlier exchange, it asks for the shortlist. A change in price needs comparable evidence from both periods.

## How it works

- **Memory:** SQLite stores original conversations and search results. The app uses dates in the user's time zone and full-text search to find relevant history.
- **Research:** Gemini can call one tool, Tavily web search. The server validates each batch, stores the results, and checks cited values and pricing qualifiers before accepting a comparison.
- **Limits:** Each turn shares a 60-second deadline and a budget of three model attempts across planning, synthesis, and recovery. Missing or incompatible evidence can leave a result unverified or marked as not comparable.

[DESIGN.md](DESIGN.md) covers the architecture and tradeoffs.

## Checks

| Command | What it does |
| --- | --- |
| `npm test` | Runs offline tests with fixture providers. No keys needed. |
| `npm run test:http` | Checks streaming, cancellation, and persistence through a local HTTP server. |
| `npm run build` | Typechecks the project and builds the client. |
| `npm run probe` | Checks Gemini capabilities using the configured key. |
| `npm run evaluate:live` | Prints the live evaluation plan without using quota by default. |

For the fixture browser smoke test, install Playwright locally with `npm install --no-save --package-lock=false playwright`, run `npx playwright install chromium`, then run `npm run smoke:browser`.

To run the live evaluation, set `MINIMI_LIVE_OPTIN=1` before running `npm run evaluate:live`. In PowerShell, use `$env:MINIMI_LIVE_OPTIN = "1"`. The evaluation and provider probe use API quota. The app allowlists free-tier models, and the account billing tier depends on the keys you supply.

## Data and privacy

Minimi stores conversations and retrieved evidence in local SQLite. It sends prompts and relevant history to Gemini, and sends search queries to Tavily. API keys stay in the server process. Deleting a conversation removes its local records and marks linked evidence unavailable. Provider-held copies are governed by each provider's policy.
