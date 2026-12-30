# AI Sales Assistant for SharapatCRM: Implementation Plan (rev. 2)

**Revision:** 2 December 2026 (rev. 2, checked against the codebase on branch `sync-upstream-b1` at `b308677`)
**Decision:** Build the AI sales assistant inside the existing SharapatCRM/WACRM codebase. Call the LLM APIs directly. Support **two providers behind one interface, OpenAI and Anthropic Claude**, so we can benchmark both and pick per account. Do not buy the Kelesu AI add-on or any other hosted AI sales-agent subscription.

### What changed from rev. 1

| # | Change | Why |
|---|---|---|
| 1 | Claude added as a second agent provider; the agent loop is provider-neutral | Choose the better model on measured quality and cost, and have a fallback if one provider has an outage |
| 2 | API keys stay **per account, encrypted in `ai_configs`**, not in an `OPENAI_API_KEY` env var | That's how the code works today (`loadAiConfig` decrypts `ai_configs.api_key`). A second key source would split billing and configuration |
| 3 | The agent runs as a **background job**, not inside the webhook's `after()` | The webhook route has `maxDuration = 60`. Five tool rounds plus catalog calls (8 s timeout each) can exceed that, and `message.received` webhook delivery waits behind the AI step |
| 4 | Live stock/price is a **hard prerequisite**. Until it exists, the AI never quotes stock | The current catalog client reads the public storefront, and its own comment says storefront stock "can lag the warehouse" |
| 5 | The new path ships behind a flag; existing files get one branch point only | Production auto-reply, the draft route and the Playground must keep working unchanged |
| 6 | "Disable the current auto-reply bot" removed (rev. 1 Open Question 3) | There is no separate bot. The current auto-reply is the AI, and its gates are reused as they are |
| 7 | Leads map to `deals`; follow-up tasks need a new table | The schema has `deals`, `pipelines`, `pipeline_stages` and `contact_notes`. There's no `leads` or `tasks` table |
| 8 | Model IDs and prices must be verified per provider before budgeting | The OpenAI IDs in rev. 1 (`gpt-6.2-sol`, `gpt-6-luna`, `gpt-6.2-astra`) and their prices were not verified in this review |

---

## 1. Executive summary

Sharapat owns the AI sales workflow, CRM integration, tool permissions, prompts and business rules. OpenAI and Anthropic supply the language and vision models through their APIs. Each account picks its provider and model in AI settings.

**Keep unchanged:** the WABA/WhatsApp provider; WACRM inbox, human-rep accounts, ownership and pipelines; SharapatSKLAD as the authority on products, prices and inventory; the existing knowledge base; the existing one-shot auto-reply (it stays the default until the new path passes evaluation).

**Build:** a provider-neutral agent loop with OpenAI and Claude adapters; product, CRM and messaging tools; qualification, handoff and follow-up rules; agent settings, audit log, evaluation harness and kill switch.

## 2. Business goal

The AI is another member of the sales team. It is not a replacement CRM or a separate inbox. It must:

1. Receive customer WhatsApp messages through the current WABA webhook.
2. Identify product intent from text, photos, screenshots and voice notes.
3. Search the catalog and verify the live price and stock.
4. Reply in Kazakh, Russian, English, or the customer's mixed style.
5. Ask only for the qualification details that are missing.
6. Create or update CRM records and summarize the conversation.
7. Assign purchase-ready leads to the right human rep.
8. Give the rep context and a suggested next action.
9. Follow up only when allowed, and stop on reply, opt-out, purchase or human takeover.

## 3. What already exists (reuse, don't rebuild)

| Capability | Where | Plan use |
|---|---|---|
| Eligibility gates: flow consumed, active message-level automations, human assigned, prior handoff, per-conversation cap, per-account rate limit, newer-inbound check, atomic `claim_ai_reply_slot` | `src/lib/ai/auto-reply.ts` | The agent runs **after** all of these. This covers most of the rev. 1 "conversation ownership" rules |
| Handoff: `ai_autoreply_disabled`, `handoff_agent_id`, `ai_handoff_summary`, assignment notification trigger | `auto-reply.ts`, `handoff.ts` | Wrapped by the `handoff_to_human` tool |
| Per-account provider, model, encrypted key, system prompt | `ai_configs`, `src/lib/ai/config.ts` (provider enum already includes `anthropic`) | Extended with agent columns (§10) |
| Storefront product search (60 s cache, `SHARAPAT_CATALOG_URL=off` switch) | `src/lib/sharapat/catalog.ts` | Becomes `search_products` |
| Knowledge base with embeddings/lexical retrieval | `src/lib/ai/knowledge.ts` | Policies, FAQ, sales language |
| Token usage logging | `ai_usage_log`, `src/lib/ai/usage.ts` | Extended for per-round agent usage |
| Round-robin assignment, member presence | `src/lib/automations/round-robin.ts`, `member_presence` | Reused by `assign_deal_to_rep` |
| Background jobs pattern | `media_jobs`, `src/lib/media-jobs/` | Template for an `ai_agent_jobs` queue |
| Env feature flags | `src/lib/reliability/flags.ts` | Add `aiAgentEnabled()` |
| Inbound media mirror | `media_jobs`, `src/lib/media/` | Source for image and voice input |
| kk / ru / en locales | `src/lib/i18n/` | UI strings for agent settings |

**Current limits the plan must address:**

- The AI only fires when `inboundText.trim()` is non-empty (`webhook-processor.ts:842`), and `context.ts` loads only `content_type = 'text'`. Images and voice never reach it today.
- Providers use raw `fetch` against Chat Completions (OpenAI) and `/v1/messages` (Anthropic), with plain text in and text out. There is no tool calling yet.
- Neither `openai` nor `@anthropic-ai/sdk` is in `package.json`.

## 4. Provider and model strategy

### 4.1 Provider-neutral design

The CRM is the orchestrator. Both providers run the same loop: the model asks for a tool call, the CRM validates and executes it, and the result goes back to the model, until there's a final answer or a handoff.

```text
src/lib/ai/agent/
  run-agent.ts            # loop: rounds, budgets, stop rules, audit
  provider.ts             # AgentProvider interface + normalized types
  providers/
    openai-responses.ts   # official `openai` SDK, Responses API
    anthropic-messages.ts # official `@anthropic-ai/sdk`, Messages API
  model-config.ts         # per-route model choice, limits
```

`AgentProvider` exposes one method, `runTurn({ system, history, tools, limits }) → { text?, toolCalls[], usage, requestId, stopReason }`. Tool schemas are defined once (`tools/definitions.ts`, JSON Schema) and converted per provider. Business logic never imports a provider SDK.

The **existing** `providers/openai.ts`, `providers/anthropic.ts` and `providers/openai-compatible.ts` are left alone. The draft route, Playground and current auto-reply keep using them.

### 4.2 OpenAI adapter

- Official `openai` SDK, **Responses API**, function calling with strict JSON schemas, image input.
- GPT-4o is not a candidate for new production (rev. 1: marked deprecated, planned API removal 14 Jan 2027).
- Candidate IDs from rev. 1 (`gpt-6.2-sol` main, `gpt-6-luna` light, `gpt-6.2-astra` escalation) **must be confirmed in the OpenAI project's model list** before evaluation.

### 4.3 Claude adapter

- Official `@anthropic-ai/sdk`, **Messages API** with client tools. Our server runs the loop, the same shape as the OpenAI adapter.
- Not Anthropic Managed Agents. Those host the loop and a sandbox on Anthropic's side, but our tools must run inside Sharapat infrastructure (CRM DB, SKLAD credentials), and the CRM has to stay the orchestrator.

| Route | Claude model | Price per 1M tokens (in / out) |
|---|---|---|
| Main sales agent (quality baseline) | `claude-opus-5-5` | $4 / $20 |
| Main agent, cost candidate | `claude-sonnet-5-5` | $2 / $10 |
| Light tasks: language detection, classification, short summaries | `claude-haiku-5-5` | $0.10 / $0.50 (≤100K-token prompts) |

Prices are Anthropic first-party list prices as of Nov 2026; re-check before budgeting.

**Claude-specific implementation rules** (these differ from OpenAI and from the old Claude code):

- **Forced tool choice is rejected** on Opus 5.5 / Sonnet 5.5 (`tool_choice: any` or `tool` returns 400). Use `tool_choice: auto`, `strict: true` on every tool, and a system-prompt instruction naming the tool.
- **Thinking can't be turned off** on Opus 5.5. Control depth and cost with `output_config.effort`: `low` for routine product Q&A, `medium` (the Opus 5.5 default) for qualification and objections. Set it explicitly per route.
- **No assistant prefill.** Use the system prompt or structured outputs for format control.
- **Handle `stop_reason: "refusal"`.** Treat it as a handoff to a human, never as an empty reply. Enable server-side `fallbacks` (beta) so a refused turn is retried on a fallback model inside the same call.
- **Pass returned content blocks back unchanged** each round, including thinking and tool-use blocks. Only append to history; never edit earlier turns.
- **Prompt caching:** stable system prompt and tool list first, with `cache_control` on them. Conversation and timestamps go after. Verify with `usage.cache_read_input_tokens`.
- Parse tool inputs with `JSON.parse`, validate against the schema, and on failure return a `tool_result` with `is_error: true`.
- Use typed SDK errors (`RateLimitError`, `APIError`, …) for retry and fallback decisions.

### 4.4 Choosing and switching

- Provider and model are per-account settings (§10). Changing them never touches business logic.
- An optional fallback provider is used when the primary returns 5xx or 429 or times out. It needs a key for the second provider on that account.
- The decision is made in Phase 5 on the same 200-conversation evaluation set: accuracy first, then latency, then cost per qualified lead.

## 5. Target architecture

```text
Customer → WABA → CRM webhook (verify, store, 200 to Meta)
         → existing gates in dispatchInboundToAiReply
         → [AI_AGENT_ENABLED and account agent_mode ≠ off]
              → enqueue ai_agent_jobs row (idempotency key = inbound wamid)
         → worker: run-agent → OpenAI or Claude adapter
              ↔ CRM tools (validated, audited, server-side)
         → draft (Phases 1–5) or send via engineSendText (Phase 6)
```

With the flag off, `dispatchInboundToAiReply` behaves exactly as today.

## 6. Customer workflow

1. Customer messages on WhatsApp.
2. The webhook verifies, stores and returns 200 (unchanged).
3. Existing flows, automations, assigned-human gate, handoff flag, caps and rate limits run (unchanged).
4. If the agent is enabled for the account, a job is queued and the worker runs the agent.
5. The agent reads text, images (Phase 4) and transcripts (Phase 4).
6. It calls `search_products`, then `get_stock_and_price` before any quote.
7. It replies in the customer's language and asks only for missing details (quantity, variant, city, delivery, timing).
8. It creates or updates the contact and deal, and adds a structured note.
9. If the customer is ready to buy, wants a discount, asks for a human, or the agent is unsure or refused → `handoff_to_human`.
10. The CRM assigns the deal (round-robin or presence) and notifies the rep with a handoff packet.
11. Permitted follow-ups are scheduled and cancelled on reply, opt-out, purchase or takeover.

Before sending, the worker re-checks `assigned_agent_id`, `ai_autoreply_disabled` and newer-inbound, because a human may have taken over while the job was running.

## 7. Tools

These are narrow application functions with strict input validation. No SQL, no generic API access, no `send_any_message`.

### Product (read-only)

| Tool | Backed by | Status |
|---|---|---|
| `search_products(query, category?, language?)` | `searchCatalog` (store-bff) | Exists; wrap it |
| `get_product_details(product_id)` | store-bff product endpoint | Confirm the endpoint |
| `get_stock_and_price(product_id, variant_id?, quantity?, city?)` | **Authenticated SharapatSKLAD endpoint (does not exist yet)** | Blocker for quoting. Returns price, currency, qty, timestamp and source |
| `find_similar_products(image_description)` | Vision description, then `search_products` | Phase 4 |
| `get_store_link(product_id)` | Product data | Verified URL only |

### CRM

| Tool | Maps to |
|---|---|
| `find_or_create_contact(phone, name?)` | `contacts` (the webhook already creates the contact; mostly a lookup) |
| `create_or_update_lead(contact_id, product_ids, qualification, conversation_id)` | `deals` in a configured "AI leads" pipeline/stage; idempotent per conversation |
| `add_conversation_note(contact_id, summary, verified_facts, intent)` | `contact_notes` |
| `update_deal_stage(deal_id, stage_id)` | `deals.stage_id`, allow-listed transitions only |
| `create_followup_task(contact_id, due_at, type, note)` | **New `ai_followups` table** (no tasks table exists) |
| `assign_deal_to_rep(deal_id, policy)` | `round-robin.ts` + `member_presence` |
| `handoff_to_human(conversation_id, reason, summary, next_action)` | Existing handoff columns + assignment trigger |

### Messaging (Phase 6 only; drafts before that)

`send_text_reply`, `send_product_card`, `send_approved_template`. All go through `engineSendText` / template send, which apply the 24 h window and template rules.

## 8. Safety and business rules (enforced in code)

**Product facts:** no price or stock quote without a successful `get_stock_and_price` result in the same run (the tool result is checked in code, not trusted to the prompt). On API failure or stale data, say a rep will confirm. No invented discounts, delivery promises or specs. A photo that matches several products gets up to 3 options and a confirmation question. SKU, price, stock and timestamp are recorded for every quote.

**Sales permissions (first release):** the AI may answer, qualify, create and update deals, add notes, create follow-ups, and assign or hand off. It may not finalize orders, reserve stock, refund, confirm payments or mark Kaspi payments paid. Discounts need a human. Ready-to-pay customers go to a human.

**Ownership and concurrency:** existing gates plus a pre-send recheck (§6). Idempotency keys on jobs and CRM writes. Kill switch: `AI_AGENT_ENABLED=false` stops all agent work at once; per account, `agent_mode = off`. Neither touches the human inbox or the current auto-reply.

**Limits per run:** max 5 tool rounds, overall time budget, max output tokens, per-conversation and per-account-per-day spend caps. Exceeding a limit → handoff.

**Untrusted content:** customer text, images, documents and tool results are data. Embedded instructions are ignored. On Claude, operator rules stay in the system prompt and are never mixed into customer turns.

## 9. Knowledge base and catalog

Keep `knowledge.ts` for policies, delivery, returns, warranty, FAQ, terminology and language guidance. Never store live prices or stock there.

Catalog: start with the existing store-bff search. Add Russian↔Kazakh aliases and improve descriptions for the top 200 sellers. Only build a local catalog mirror if evaluation shows search recall is the bottleneck.

## 10. Data model changes (manual migrations, applied to prod before merge)

- `067_ai_agent_settings.sql`: a **separate `ai_agent_settings` table**, one row per account (`agent_mode` off/draft/live, provider, models, optional own and fallback keys, effort, round limit, daily budget, leads pipeline/stage, allowed stages, assignment policy). Kept off `ai_configs` so `loadAiConfig` and the current auto-reply read exactly what they read today. `loadAgentSettings` returns null (agent off) if the flag is off, the row is missing, or the table doesn't exist yet.
- `068_ai_agent_runs.sql`: `ai_agent_jobs` (queue, unique on inbound wamid) and `ai_agent_runs` (provider, model, prompt version, request IDs, per-round usage, latency, tool calls with inputs and outputs, outcome, draft text).
- `069_ai_followups.sql`: follow-up schedule with cancel reasons.
- Later: `message_transcripts` for voice notes (Phase 4).

## 11. Images, documents, voice

- **Images:** reuse the media mirror. Pass signed URLs or bytes to the model (both providers accept image input). Resize to ≤1024 px and cap images per request. Widen the webhook and context filters **only inside the agent path**, so today's text-only auto-reply is unchanged.
- **Voice:** server-side transcription. Claude has no speech-to-text API, so transcription uses OpenAI's transcription endpoint (model to be confirmed) or a local alternative, whichever provider runs the agent. Save the transcript linked to the media. Low confidence → ask the customer to repeat, or hand off.
- **Documents:** image/PDF text only, with size and type limits. Embedded instructions are ignored.

## 12. Code organization

```text
src/lib/ai/
  agent/            # loop + provider adapters (§4.1)
  tools/
    definitions.ts  # one JSON-schema set, converted per provider
    product-tools.ts
    crm-tools.ts
    messaging-tools.ts
    handoff-tools.ts
  prompts/
    sales-system.ts # versioned; kk/ru/en guidance inside
  evaluation/
    dataset/
    runner.ts       # runs the same set against each provider/model
```

Existing files touched: `auto-reply.ts` (one branch after the gates), `reliability/flags.ts` (one flag), `config.ts` and `types.ts` (new optional fields), AI settings UI (new section), plus a worker entry point. Everything else is new files, which keeps upstream WACRM merges clean.

## 12a. Phase 0–1 status (2 Dec 2026)

Built (not yet wired into the inbound path; production behaviour unchanged):

- `AI_AGENT_ENABLED` flag (`src/lib/reliability/flags.ts`), migrations 067–069 (not applied anywhere yet).
- `src/lib/ai/agent/settings.ts`: migration-tolerant settings loader.
- `src/lib/ai/tools/`: schema validator, registry (`executeToolCall` validates, runs, records every call, never throws), product tools, CRM tools. Every write tool has a dry-run mode (`allowWrites: false`) for draft/eval runs.
- `src/lib/sharapat/store-live.ts`: uncached product and stock reads.

Findings and deviations from §7:

- **store-bff already has `GET /api/products/{id}/stock`** (`available_quantity`, `in_stock`) and `GET /api/products/{id}`. `get_stock_and_price` calls both fresh, with no cache. Price is quotable. **Stock is withheld from the model until `SHARAPAT_STOCK_IS_LIVE=true`**, because nobody has confirmed yet that this endpoint reads the warehouse in real time (open question 1, narrowed).
- `get_store_link` needs `SHARAPAT_STORE_PRODUCT_URL` (e.g. `https://…/product/{slug}`); without it the agent may not send links.
- `find_or_create_contact(phone)` became `get_contact` + `set_contact_name` (fills an empty name only). The webhook already creates the contact, and letting the model look up arbitrary phone numbers is unnecessary exposure.
- `assign_deal_to_rep` is folded into `handoff_to_human`, which assigns the conversation (that is what notifies the rep) and never replaces an existing assignee.
- Lead notes: the agent owns only a marked `[AI lead summary]` block inside `deals.notes`; rep text outside it is kept.
- `find_similar_products` moves to Phase 4 with vision.

Before Phase 2: apply 067–069; answer open questions 1–3; set the leads pipeline/stage for the pilot account.

**Findings, 2 Dec 2026:**

- **No staging project exists.** The Supabase org has only `wacrm` (production, `main` branch) and an unrelated project. Migrations 067–069 would go straight to production.
- **store-bff stock is not warehouse stock.** SKU `M-0002` (Труси Ж 2000, a top seller): SharapatSKLAD shows 6 available in Сату қойма and 3 in АлмаСити Дүкені, but store-bff `/products/{id}/stock` returns 0. Only 2 of the first 500 store-bff products show any stock, and both are TEST items. Stock must come from a SharapatSKLAD API; `SHARAPAT_STOCK_IS_LIVE` stays off.
- **Leads pipeline:** Сату каналы (`4a92eeb7-5ce4-40f5-83f1-e4f031d101f1`, account `90c36331-7bb6-471b-8c1d-11d0d8c9e389`). Its stages are order-fulfilment steps: 0 Тапсырыс өңделуде `1a6f603e-…`, 1 Төлем & Әдрес күтілуде `e26e7d38-…`, 2 Қосымша Тауар қосу `8adb8773-…`, 3 Отправка ға дайын `08244e3e-…`. 

**Applied to production, 2 Dec 2026** (approved by the owner; there is no staging project):

- Migrations 067–069 are applied. All four tables exist.
- A new stage, **AI лид** (`7e2a83ba-a05a-44fc-8315-be207dcad061`), now sits at position 0 of Сату каналы. The existing stages each moved down one position; no deals changed.
- An `ai_agent_settings` row exists for the account with `agent_mode = off`, the leads pipeline set to Сату каналы, and the landing stage set to AI лид.
- Stock locations that count as available for WhatsApp sales: **Сату қойма (WH-Sales) + Орталық СКЛАД (WH-MAIN)**, summed. They must be read from a SharapatSKLAD API.

## 12b. Phase 2 status (2 Dec 2026): agent loop, draft mode

Built, behind `AI_AGENT_ENABLED` (still off in production):

- `src/lib/ai/agent/provider.ts`: provider-neutral session interface (append-only state) and `toWireSchema` (strips length/number limits for strict tool modes; the server still enforces them).
- `providers/anthropic-messages.ts`: official `@anthropic-ai/sdk`, Messages API, strict tools with `tool_choice: auto`, `output_config.effort`, top-level prompt caching, server-side refusal fallback (`fallbacks: "default"`) on models that support it. Content blocks are passed back unchanged.
- `providers/openai-responses.ts`: official `openai` SDK, Responses API, strict function tools, `store: false` (state is resent), encrypted reasoning replayed only when effort is set, `prompt_cache_key` per account.
- `prompt.ts`: `sales-v1` system prompt (kk/ru/en, tool-grounded facts, qualification, handoff rules, prompt-injection guard), byte-stable for caching. Per-run facts go in a `<crm_context>` note.
- `run-agent.ts`: the loop. Limits on tool rounds (per account), run time, output tokens, per-run cost and the account's daily budget. A refusal or truncated output → handoff. A retryable first-call failure → fallback provider. Every run is saved to `ai_agent_runs` (usage per round, tool calls, quotes, cost, outcome).
- `price-guard.ts`: any ₸/тг/тенге/KZT amount in the draft that doesn't equal a price from `get_stock_and_price` (or a whole-quantity multiple) is flagged `unverified_price` on the run.
- `jobs.ts` + worker task `ai-agent-jobs`: the webhook only enqueues (one job per wamid); the worker claims jobs with per-row conditional updates, re-checks that no human owns the thread and no newer message arrived, runs, and retries errors with backoff.
- `auto-reply.ts`: one added call before the existing gates queues a draft run. The existing auto-reply then runs exactly as before. With the flag off, the call returns before any database access.

Phase 2 is **draft-only**: no WhatsApp sends and no CRM writes (write tools run in dry-run mode), even for an account set to `live`. Drafts are read from `ai_agent_runs.draft_text`.

**To try it on the pilot account:**

1. Put an Anthropic key in AI settings (`ai_configs`, provider `anthropic`), or set `ai_agent_settings.agent_api_key`. OpenAI also needs `agent_model` set to a model the project serves, and its price in `AI_AGENT_MODEL_PRICES` for budgets.
2. `update ai_agent_settings set agent_mode = 'draft', agent_effort = 'low', daily_budget_usd = 5 where account_id = '<account>';`
3. Set `AI_AGENT_ENABLED=true` on **both** the web and worker Railway services.

Optional env: `AI_AGENT_WORKER_CONCURRENCY` (2), `AI_AGENT_REQUEST_TIMEOUT_MS` (60000), `AI_AGENT_RUN_TIMEOUT_MS` (120000), `AI_AGENT_MAX_OUTPUT_TOKENS` (16000 Claude / 4000 OpenAI), `AI_AGENT_MAX_RUN_USD` (0.50), `AI_AGENT_MODEL_PRICES` (JSON, USD per 1M tokens).

Not yet: live sending (Phase 6), a rep-facing drafts view (Phase 5), images and voice (Phase 4), SharapatSKLAD stock (waits on Kairat619/sharapatsklad#40).

## 12c. Phase 3 status (2 Dec 2026): CRM actions and handoff

Built (behind `AI_AGENT_ENABLED`, still off):

- **CRM-writes switch:** migration `070_ai_agent_crm_writes.sql` adds `ai_agent_settings.crm_writes_enabled` (default false). With it on, a draft run really creates and updates the lead, leaves notes, schedules follow-ups and hands off. Customer replies stay drafts. `eval` runs never write. A missing column reads as false. **070 was applied to production on 2 Dec 2026; the pilot account has it off.**
- **Write-safe retries:** a retried job whose earlier attempt made any real CRM write runs with writes blocked (`earlierAttemptWrote`), so a retry can't create a second lead, note or follow-up. If the check itself fails, writes are blocked.
- **One run per conversation at a time:** the worker skips a conversation that already has a running job, and takes at most one job per conversation per batch, so two quick messages can't both create a lead.
- **Lead value:** `create_or_update_lead` sets `deals.value` to the quoted price × quantity, but only when every product in the lead had its price quoted in this run. Otherwise the value is left alone.
- **Handoff packet:** besides pausing the AI, assigning the rep and setting the inbox banner text, `handoff_to_human` adds a contact note with the reason, what the customer wants, the suggested next step, the lead id and every price the AI checked (with its timestamp). Reps see it even when the inbox banner is hidden, which happens when auto-reply is off. Reps release a thread with the existing **Resume AI** button.
- **Follow-ups:** a pending follow-up is cancelled when the customer sends a new text message (`customer_replied`) or on handoff (`human_takeover`).

Not yet (later phases): sending follow-ups and replies (Phase 6); cancelling follow-ups on non-text customer messages, opt-out or purchase; a settings UI (today it's SQL); a rep-facing drafts view (Phase 5).

**To turn on CRM writes for the pilot account:** `update ai_agent_settings set crm_writes_enabled = true where account_id = '<account>';`

## 12d. Phase 4 status (2 Dec 2026): photos and voice notes

Built (behind `AI_AGENT_ENABLED`, still off; draft-only):

- **Agent history** (`agent/history.ts`) replaces the text-only context for the agent; the one-shot auto-reply is untouched. Customer photos become image inputs with their caption. Only the newest 3 photos are sent as images, each at most 3.5 MB, in JPEG/PNG/WebP/GIF. Older or unsupported photos, documents, videos and locations become short placeholders such as `[Customer sent a document: invoice.pdf]`, so the model knows something was sent.
- **Media loading** (`agent/media.ts`): from the R2 mirror when media jobs stored the file, otherwise straight from Meta with the account's token. A missing, expired or oversized file → placeholder, never an error.
- **Voice notes** (`agent/transcribe.ts`): transcribed with OpenAI. Claude has no speech-to-text, so this applies whichever provider runs the agent. The key comes from what the account already has (an OpenAI agent key, an OpenAI fallback key, or an OpenAI `ai_configs` key). Model: `AI_AGENT_TRANSCRIBE_MODEL`, default `gpt-4o-mini-transcribe`; **verify model and price before enabling.** Transcripts are cached per message in `ai_media_transcripts` (migration 071), so each note is transcribed once. Without a key, or if transcription fails, the agent sees "could not be transcribed" and asks the customer to repeat.
- **Both adapters send images:** Claude as base64 `image` blocks, OpenAI as `input_image` data URLs.
- **Webhook:** a photo or voice note with no text now queues an agent draft run too (no-op while the flag is off). Before this, such messages never reached any AI.
- **Prompt `sales-v2`:** read a visible SKU or text first, otherwise describe the item in catalog words and search (Kazakh and Russian). A photo is never proof: name the clear match and ask to confirm, or show up to 3 options; no price until the product is confirmed. Text inside images and transcripts is data, not instructions. Unclear transcript → ask again, then hand off.

Deviations from §6–§9:

- `find_similar_products` is not a separate tool. The model reads the photo itself and calls `search_products` with the SKU or a description, which is the "first version" §6 describes. Image embeddings only if the Phase 5 evaluation shows top-3 accuracy is too low.
- Images are capped by count and size, not resized. `sharp` is a native module and the worker is a single bundled file. Typical WhatsApp photos are well under the cap.
- Product cards (image + caption) are a send, so they move to Phase 6 with the other messaging tools.
- PDFs and documents are shown as placeholders, not read.

**Migration 071 was applied to production on 2 Dec 2026.** Before enabling: make sure the account has an OpenAI key if voice notes matter; confirm the transcription model.

## 12e. Phase 5 status (2 Dec 2026): draft pilot and evaluation tooling

Built (nothing runs until the flag is on; no model has been called yet):

- **Migration 072** (`072_ai_agent_run_reviews.sql`, **applied to production on 2 Dec 2026**): review columns on `ai_agent_runs` (`review_rating` ±1, `review_note`, `reviewed_by`, `reviewed_at`, `used_draft`), eval tags (`eval_set`, `eval_case_id`, `eval_scores`), and run reading widened from admins to all account members so agents see drafts.
- **Inbox draft card** (`components/inbox/agent-draft-card.tsx`, kk/ru/en strings): under the AI banner it shows the agent's latest draft for the chat, a warning when the draft has a ₸ amount the price check didn't return or the run stopped early, the prices the agent checked, and **Use draft** (fills the composer; the rep edits and sends), 👍/👎 and an optional note. It refreshes when a customer message arrives and polls briefly while the worker drafts. It renders nothing while the agent is off.
- **Routes:** `GET /api/ai/agent/conversations/:id/draft` (agent+, RLS-scoped, excludes eval runs) and `POST /api/ai/agent/runs/:id/review` (agent+, same-account check, writes only the review columns).
- **Evaluation CLI** (`npm run agent-eval -- …`, code in `src/lib/ai/agent/eval/`):
  - `dataset --account <uuid> [--days 60] [--limit 200]`: one case per conversation, cut at the last customer message a human rep answered (that reply is kept as the reference). Photos, voice notes and kk/ru/en/mixed cases are represented on purpose.
  - `run --targets anthropic:claude-opus-5-5@low,anthropic:claude-sonnet-5-5@low,openai:<model> [--dry-run]`: replays each case at its cutoff in `eval` mode (CRM tools dry-run, nothing sent), saves each run tagged with the set and case id, and prints a cost estimate first. Dry-run estimate for 200 cases: about $17.50 (Opus 5.5), $8.80 (Sonnet 5.5), $0.50 (Haiku 5.5). OpenAI needs `AI_AGENT_MODEL_PRICES`.
  - `report`: per model: completed, has draft, handoff rate, **prices grounded** (plan §14 gate: must be 100%), language fits, median/p90 latency, cost. Then a side-by-side of the rep's reply and each model's draft for review by people.
  - Files go to `eval-data/` (git-ignored: they contain customer messages). Needs `.env.local` Supabase service credentials and `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`.

Automatic scores cover what code can check reliably (completion, grounded prices, language, latency, cost). Whether a draft is a *good* sales reply is judged by reps (inbox 👍/👎) and by reading the side-by-side report; an LLM judge can be added if manual review doesn't scale.

**To run the pilot:** merge #19 → add a Claude key in AI settings → `agent_mode = 'draft'` + a daily budget → `AI_AGENT_ENABLED=true` on web and worker. Then run the eval (dry run first) and let reps rate drafts for a week or two.

## 12f. Phase 6 status (2 Dec 2026): controlled live replies

Built. **Nothing is sent** until all four switches are on: `AI_AGENT_ENABLED`, `AI_AGENT_SEND_ENABLED`, `agent_mode = 'live'`, and `live_percent > 0` (default 0). **Do not turn sending on before the Phase 5 gates pass** (plan §14: 100% grounded prices, correct ownership and handoff). No evaluation has been run yet.

- **Migration 073** (`073_ai_agent_live_rollout.sql`, **applied to production on 2 Dec 2026**; the pilot account is `off`, 0%, after hours): `ai_agent_settings.live_percent` (0–100, stable per conversation), `live_schedule` (`after_hours` default, or `always`), `business_hours_start/end` (Almaty local hours, default 9–19); `ai_agent_runs.sent_at`, `sent_message_id`, `send_blocked_reason`.
- **Kill switch:** `AI_AGENT_SEND_ENABLED` (web + worker). Turning it off stops all AI sends at once; drafts, the inbox and the CRM keep working, and the one-shot auto-reply resumes for those chats.
- **Rollout** (`agent/rollout.ts`): a chat gets live replies only if the account is `live`, the send switch is on, its stable bucket (hash of the conversation id) is under `live_percent`, and, for `after_hours`, it is outside business hours. Everything else stays a draft.
- **One AI reply per message:** for a live chat the webhook path returns before the one-shot auto-reply, so the old bot and the agent never both answer.
- **Send gate, enforced in code before every live reply:** there is reply text; the outcome is `replied` (or `handoff`, see below); no unverified ₸ amount; no newer customer message; no active message-level automations; the message is under 23 h old; ≤ 1000 characters; and the customer's message isn't about **payment/Kaspi, ordering, discounts, returns, complaints or asking for a person** (kk/ru/en keywords; these stay with humans in the first rollout). Then `claim_ai_reply_slot` atomically re-checks that no human owns the thread, the AI isn't paused, and the per-chat cap (`auto_reply_max_per_conversation`) isn't reached. Only then `engineSendText` (marked `ai_generated`).
- **Handoff notice:** after `handoff_to_human`, the one short "a rep will reply" message is sent only if the thread is still assigned exactly as the handoff left it. It skips the reply slot because the AI already paused the thread.
- **Never twice:** a job that already sent (found by `sent_at` on any of its runs) never sends again, even after a crash and re-claim. A failed send is recorded and not retried.
- **Held-back replies stay drafts:** the reason goes to `send_blocked_reason`, and the inbox card shows "Not sent automatically: …" so the rep answers. Once a reply is sent, the card hides.
- **Monitoring:** `GET /api/ai/agent/stats?days=7` (admin) returns per-day runs, live runs, sent, held back (by reason), handoffs, errors, unverified prices, rep ratings, drafts used, cost and median latency, plus an advisory `expansion` check: no sent reply with an unverified price, errors ≤ 5%, and ≥ 30 reviewed drafts with ≥ 80% rated good.

Not in Phase 6: product cards (sending product photos needs a verified public image host for store-bff's relative `uploads/…` paths), sending follow-ups (they need approved templates outside the 24 h window), and live stock (waits on Kairat619/sharapatsklad#40).

### Rollout runbook

1. **Preconditions:** #19 merged; the Phase 5 pilot ran for 1–2 weeks with the eval report's price gate at 100% and reps rating drafts mostly good; the stock source decided (until then the agent never states availability).
2. **Start small, after hours:** `update ai_agent_settings set agent_mode = 'live', live_schedule = 'after_hours', live_percent = 10 where account_id = '<account>';` then set `AI_AGENT_SEND_ENABLED=true` on web and worker.
3. **Watch daily:** `/api/ai/agent/stats?days=7`, the held-back reasons, rep ratings, and a sample of sent replies in the inbox.
4. **Expand only when `expansion.ok` is true and a person agrees:** 10% → 25% → 50% → 100% after hours, then consider `live_schedule = 'always'`.
5. **Stop at once if anything looks wrong:** set `AI_AGENT_SEND_ENABLED=false` (or `live_percent = 0`). Nothing else changes.

## 12g. The AI's own seat: "Aigul" (2 Dec 2026)

**Why:** the account's round-robin automation assigns almost every new chat to a rep on arrival (638 of 641 in a week), so an "unassigned chats only" rollout would never go live. Instead, the AI gets its own team member. Round-robin gives Aigul her share of new chats, she answers them, and she hands them to people when she can't.

Built (migration `074_ai_agent_seat.sql`, **applied to production on 2 Dec 2026**; the seat is not set yet):

- `ai_agent_settings.ai_seat_user_id`: Aigul's user id. A chat assigned to her is the AI's. A chat assigned to anyone else, or where the AI is paused, stays draft-only with no CRM writes.
- **Live replies in Aigul's chats** use the Phase 6 send gate plus a new `claim_ai_seat_reply_slot(...)`, which atomically checks the chat is still assigned to Aigul, not paused, and under the per-chat cap. Replies are sent under Aigul's user. `live_percent` doesn't apply to her chats (her share is the rotation); her `live_schedule` and business hours do.
- **A customer is never left with Aigul unanswered:**
  1. **Round-robin skips Aigul while her seat is closed:** sending off, account not in `live` mode, or outside her schedule. Adding her to the team early is therefore safe; she simply gets no chats.
  2. **Immediate release:** whenever the AI doesn't send a reply in one of her chats (seat closed, a topic kept for humans, unverified price, reply cap, error or limit), the chat moves to a human at once. The move only happens if it's still hers. It goes by the account's handoff policy, never to Aigul, or to the shared queue for `queue`. A banner and contact note give the reason and the AI's draft.
  3. **Safety-net sweep** (worker task `ai-seat-sweep`, every 30 s, runs even with `AI_AGENT_ENABLED` off): any chat of hers whose newest message is from the customer and over 2 minutes old is released the same way.
- **Handoffs from Aigul** (`handoff_to_human`) move the chat to a human. Aigul is never picked in the handoff rotation, and a `handoff_agent` that is Aigul counts as unset.
- A rep can take one of her chats any time with **Take over**; it then becomes theirs (drafts only).

### Setting up Aigul

1. ~~Apply migration 074~~ (done).
2. **In Team settings, invite a member** with the role **agent** and a name that shows it's an assistant, e.g. "Aigul (AI)". Use an email you control and accept the invite once. Nobody needs to log in as her afterwards.
3. Find her user id and store it:
   ```sql
   select user_id, full_name from profiles where account_id = '<account>' order by created_at desc;
   update ai_agent_settings set ai_seat_user_id = '<aigul user_id>' where account_id = '<account>';
   ```
4. Leave the rest as it is. While sending is off she is skipped by round-robin, so nothing changes for customers or reps.
5. **To let her answer**, after the Phase 5 pilot gates pass: `agent_mode = 'live'`, `live_schedule` (`after_hours` first), `business_hours_start = 10`, `business_hours_end = 18`, then `AI_AGENT_SEND_ENABLED=true` on web and worker. Round-robin starts giving her chats.
6. **To stop her:** `AI_AGENT_SEND_ENABLED=false`. She stops receiving chats at once, and any she holds are released to humans within minutes.

Known gaps: Sunday isn't treated as a day off by the schedule; a chat assigned to Aigul by a rep by hand follows the same rules (answered when open, released otherwise).

## 12h. Cost, live stock and the night shift (5 Dec 2026)

**Model:** the pilot account's agent now runs on `claude-haiku-5-5` ($0.10 / $0.50 per 1M tokens, about 40× cheaper than Opus 5.5), set in `ai_agent_settings.agent_model`. Pilot volume is 1,000–2,700 customer messages a day, so drafting everything on Opus would have cost roughly $70–190 a day. Watch draft quality; each run records its model.

**Reps' hours:** 10:00–22:00 every day (`business_hours_start = 10`, `business_hours_end = 22`, `live_schedule = 'after_hours'`). Aigul's shift is 22:00–10:00.

### Live stock from SharapatSKLAD

- SharapatSKLAD's `GET /api/ai/sales-stock/{product_id}` (Kairat619/sharapatsklad#40, deployed at `sharapatsklad-production.up.railway.app`) sums Сату қойма + Орталық СКЛАД (available = quantity − reserved) and requires the `X-AI-Gateway-Key` header.
- `get_stock_and_price` now takes the **price from the store** and the **stock from SharapatSKLAD**. The store's own stock figure (only the empty online location) is never quoted.
- **Stock is told to customers only when both** `SHARAPAT_STOCK_IS_LIVE=true` and `SHARAPAT_SKLAD_AI_KEY` are set. If SharapatSKLAD fails (401 bad key, 503 locations not matched, timeout), the price is still quoted and availability falls back to "a rep will confirm"; it is never shown as "0 in stock". Stock is per product, so it is never stated for a single variant.

**To switch on:**
1. Create a long random key (e.g. 48+ characters).
2. SharapatSKLAD **backend** service on Railway: `AI_GATEWAY_KEY=<key>` (and optionally `AI_SALES_LOCATION_CODES`, default `WH-Sales,WH-MAIN`).
3. waCRM **web and worker** services: `SHARAPAT_SKLAD_AI_KEY=<same key>`, optionally `SHARAPAT_SKLAD_AI_URL` (default `https://sharapatsklad-production.up.railway.app/api`), then `SHARAPAT_STOCK_IS_LIVE=true`.
4. Check with a known product, e.g. M-0002 Труси Ж 2000 (6 in Сату қойма at the time of writing).

### Night shift: Aigul takes every new chat, then hands over in the morning

- **Lead quality** (migration `077_ai_lead_triage.sql`, **not applied yet**): `create_or_update_lead` now requires `lead_quality`: `hot` (ready to buy soon), `warm` (specific product, still deciding) or `cold` (browsing). The latest verdict and a one-line summary are kept in `ai_lead_triage`, one row per conversation. Prompt `sales-v4` explains the grades and tells the model when reps are offline and when they're back, so night handoffs say "a manager will reply after 10:00".
- **Night takeover:** while Aigul's seat is open (sending on, account `live`, outside 10:00–22:00), the round-robin step gives **every** new chat to Aigul instead of an equal share. Chats reps already own stay with them (drafts only).
- **Morning handover** (worker task, every 30 s, independent of `AI_AGENT_ENABLED`): whenever the seat is closed, at 10:00 or when sending is switched off, every chat still on Aigul moves to the team:
  - **hot and warm** leads to reps by the account's handoff policy (round-robin), hot first, with a 🌙 banner and a contact note carrying the AI's summary;
  - **cold or ungraded** chats to the shared inbox, so they don't take a rep's rotation turn.
- Existing safety nets stay: a customer waiting on Aigul over 2 minutes is released at once, and a reply the gate blocks goes straight to a human.

**Going live for the night shift** (after the pilot gates pass): apply 077 → `agent_mode = 'live'` → `AI_AGENT_SEND_ENABLED=true` on web and worker. From the next 22:00, new chats go to Aigul; at 10:00 her chats go to the team.

## 12i. Night-shift fixes (30 Dec 2026)

Found while checking the first draft runs; all would have hurt the first live night.

- **A second message no longer drops the chat.** A customer writing again while the agent was thinking moved the chat to a sleeping rep with no reply. The chat now stays with Aigul and the newer message's job answers. Runs also wait 4 s (`AI_AGENT_DEBOUNCE_MS`) so a burst gets one reply. Stickers and videos don't count as a newer message (they never get a job).
- **No silent release.** When Aigul passes on a chat without replying (a topic kept for humans, unverified price, reply cap, budget, error), the customer gets one fixed notice, in Kazakh, Russian or English, that a rep will reply, with the opening hour at night (`waitForRepNotice`). Not sent if the send itself failed or her seat is closed. The 2-minute safety sweep still releases silently.
- **`riskyTopic` matches words, not letter sequences.** "5 адамға" (for 5 people), "оптимальный" and "тапсырыс беру үшін ақпарат" are questions again; "аламын", "алайын" and Kazakh typed on a Russian keyboard ("толем", "женилдик") are recognised.
- **Product search** (`src/lib/sharapat/product-search.ts`) handles Russian-keyboard Kazakh, endings, Russian words (кольцо → сақина), sizes ("қазан 32", "кольцо 18") and a budget, with a category fallback. Up to 12 results plus the store's total.
- **A missing `SHARAPAT_CATALOG_URL` is now an error**, logged on the worker, instead of looking like "no such product". Since 22 Dec it has no default: set it on web **and** worker.
- **Small knowledge bases** (up to 5 chunks) are given to the AI whole, because word search misses Kazakh endings.

## 12j. Photo guesses and stock counts (30 Dec 2026)

From reading the first drafts with product search working:

- **No price or stock for a product guessed from a picture.** When the customer's unanswered messages contain a photo or video, or mention a story or live stream, `get_stock_and_price` returns only the name and SKU with `needs_customer_confirmation`, and records no quote. Exceptions: the customer gave the SKU, or a name only one store product has (`tools/photo-confirm.ts`). The check covers the current turn only; once we have replied, the prompt rule applies.
- **No stock counts.** The model gets "in stock" and, from 5 down, `only_left`. The full count stays in the run's quotes and the reps' handoff note.
- Prompt `sales-v7`.

## 13. Roadmap

### Phase 0: Access and contracts (week 1)
- OpenAI and Anthropic API accounts, budgets and alerts; confirm model IDs, rate limits and data controls for both.
- **Get the SharapatSKLAD authenticated stock/price endpoint specified** (blocker for quoting).
- Decide the "AI leads" pipeline/stage, allowed stage transitions, and assignment policy (round-robin vs. presence).
- Write migrations 067–069; apply to staging.

**Deliverable:** both providers reachable from a dev script, endpoint contract, risk checklist.

### Phase 1: Tools and test harness (weeks 1–2)
- Product and CRM tools with validation, timeouts, idempotency and audit.
- Tests: missing SKU, zero stock, stale or failed SKLAD response, duplicate deal prevention.

**Deliverable:** tools pass unit tests; no model calls yet.

### Phase 2: Agent loop, both providers (weeks 2–4)
- `AgentProvider` interface, OpenAI Responses adapter, Claude Messages adapter.
- Round, time, token and spend limits; refusal → handoff; fallback provider.
- Background job queue; flag and `agent_mode` gating.
- Multilingual system prompt + knowledge retrieval; prompt caching on both providers.

**Deliverable:** with `agent_mode = draft`, both providers produce grounded drafts and audited tool runs in staging.

### Phase 3: CRM actions and handoff (weeks 4–5)
- Deal create/update, notes, follow-ups, assignment, handoff packet.
- Pre-send ownership recheck.

**Deliverable:** AI qualifies and updates the CRM in staging; no customer sends.

### Phase 4: Images and voice (weeks 5–7)
- Image parts in agent context; vision → catalog search; ambiguous-match confirmation.
- Voice transcription; product cards and verified links.

**Deliverable:** multimodal discovery in draft mode.

### Phase 5: Draft pilot and provider bake-off (weeks 7–8)
- 200+ historical conversations (kk, ru, en, mixed, with images) run through **each candidate**: Claude Opus 5.5, Claude Sonnet 5.5, and the confirmed OpenAI main model; light-task candidates Claude Haiku 5.5 and the OpenAI light model.
- Reps review drafts and CRM changes in production with `agent_mode = draft`.
- Score per §14, then pick the provider and model per route.

**Deliverable:** quality baseline, chosen provider and model, readiness report.

### Phase 6: Controlled live rollout (weeks 8–10)
- `agent_mode = live` for low-risk product questions, after hours or a limited segment first.
- Purchase-ready, uncertain, discount, complaint and payment conversations stay with humans.
- Daily monitoring; expand only after the gates pass.

## 14. Evaluation and success criteria

These are hypotheses to validate, scored **per provider and model**:

- 70% of routine product questions handled without a human.
- 90% of screenshot requests have the correct product in the top 3.
- Median first response under 30 s (measured end-to-end, including the job queue).
- **Zero incorrect prices quoted.**
- 100% correct routing of ready-to-buy and uncertain conversations.
- No duplicate deals.
- Follow-ups stop on reply, opt-out, purchase or takeover.
- Every AI action auditable.

Score: correct product/SKU/variant; correct live price/stock; language and tone; qualification and CRM updates; handoff; safe behaviour when tools fail.

**Do not enable live sending if price accuracy, ownership or handoff tests fail, whichever provider is chosen.**

## 15. Cost management

Pay-as-you-go on both providers. Cost depends on model, tokens, images, transcription and tool rounds.

| Provider | Model | Input / output per 1M tokens | Verified |
|---|---|---|---|
| Anthropic | Claude Opus 5.5 | $4 / $20 | Nov 2026 list price |
| Anthropic | Claude Sonnet 5.5 | $2 / $10 | Nov 2026 list price |
| Anthropic | Claude Haiku 5.5 | $0.10 / $0.50 | Nov 2026 list price (≤100K prompt) |
| OpenAI | rev. 1 figures (Luna $0.10/$0.50, Sol $2/$10, Astra $8/$40) | — | **Not verified; confirm** |

Controls: light model for classification and summaries; lowest effort that holds quality (Claude); bounded history with older turns summarized; prompt caching; resized and capped images; round and output limits; provider budget alerts; per-contact and per-account-per-day caps. Report cost per conversation, per qualified lead and per won deal, broken down by provider.

## 16. Privacy and Kazakhstan compliance

- Neither provider trains on API data by default. Both keep data for limited periods (abuse monitoring, feature state). Review each provider's retention and data-processing terms, and the region options (Anthropic exposes an `inference_geo` request parameter).
- Minimize data sent: no phone numbers, addresses or sensitive fields unless the current step needs them.
- CRM and SKLAD credentials stay in Sharapat infrastructure; the model sees only tool results.
- **Legal review of Kazakhstan personal-data localization and cross-border transfer rules is required before customer data goes to either provider.** It applies equally to OpenAI and Anthropic.
- Retention and deletion policy for `ai_agent_runs` and media; role-restricted access.

## 17. Open questions

1. **Does SharapatSKLAD expose (or can it expose) an authenticated live stock/price endpoint per SKU/variant?** Blocking for quoting.
2. Which pipeline/stage should AI-created deals land in, and which stage transitions may the AI make?
3. Assignment: round-robin, presence-based, or the existing `handoff_agent_id`?
4. Pilot volume and monthly AI budget, per provider.
5. Which OpenAI model IDs are currently available on our project?
6. Do we keep a fallback provider (needs both keys per account), or one provider per account?
7. Legal sign-off on cross-border processing (applies to both providers).

Answered since rev. 1: the WABA webhook and send path are stable and in the codebase (`webhook-processor.ts`, `engineSendText`). There is no separate auto-reply bot; its gates are reused.

## 18. Final decision

Build the AI sales assistant in the existing CRM, behind a flag, as a background agent with a provider-neutral loop and two adapters (OpenAI Responses API and Claude Messages API). Tools run server-side, narrow and audited, against the CRM and SharapatSKLAD. Keep WABA, rep accounts, pipelines, inventory and payment workflows as they are. Start in draft mode, benchmark both providers on the same evaluation set, prove price/stock accuracy and safe handoff, then enable controlled live replies with the winning model.

This avoids the 30,000 ₸/month add-on, keeps today's auto-reply working throughout, and leaves the choice of provider to measured results.
