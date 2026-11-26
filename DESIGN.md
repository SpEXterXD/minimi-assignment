# Minimi design

## The problem

A research conversation should still be useful a week later. If a user asks whether a price has changed, the agent needs to recover the original question, identify what the earlier answer was based on, and find comparable evidence today.

## How it works

A Fastify server runs the TypeScript agent. React and Vite provide the chat interface, and server-sent events carry run status, answer text, and evidence. The client can stop a turn while research is underway.

The app resolves historical references in SQLite before calling the model. It uses time-zone-aware date windows and full-text search, with links back to the stored messages. A missing private reference gets a local clarification. Otherwise Gemini receives a bounded context and either answers directly or requests a batch of searches. Tavily web search is its only tool. The server validates the batch, saves the results, and disables tools during synthesis.

For pricing comparisons, the model proposes rows and the server checks each one. A stored quote and a captured source have different provenance. Values must appear in the cited passages, and rates with incompatible units, billing terms, or other material qualifiers are not comparable. The server calculates supported totals with decimal-safe arithmetic. Deleting a conversation invalidates conclusions elsewhere that relied on its removed sources.

## Why these choices

SQLite keeps original messages, dates, and sources inspectable and deletable. I chose that over vector retrieval because exact evidence and dates matter more for this task than finding broad semantic matches. I also ruled out multiple agents and a separate verifier call to keep latency and quota use bounded. Each turn gets three model attempts and a 60-second deadline.

Gemini 3.5 Flash-Lite worked better in the local smoke tests than 3.8 Flash, which hit capacity errors and timeouts. The provider rejected the full comparison schema, so Flash-Lite receives the same structure with fewer length constraints. The server still validates output against the full schema. Groq is an optional fallback.

## With another week

I would make all three challenge prompts repeatable live tests, with checks for citation support, missing entities, and latency. The Windows build and offline tests passed, but live results still vary in citation and vendor coverage. I would also split the turn runner into smaller phases so the retrieval, search, and answer paths are easier to change independently.
