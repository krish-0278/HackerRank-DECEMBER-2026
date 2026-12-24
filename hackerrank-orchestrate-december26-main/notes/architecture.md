# System Architecture & Cost Estimate (Step 3 Design)

## 1. Core Design Principle: Deterministic Engine + Scoped LLM

To satisfy **Engineering Rule 1** and **problem_statement.md**, all filtering, joins, cutoff enforcement, metric calculations, limit checks, and budget allocations live in **100% deterministic TypeScript**. The LLM never performs arithmetic, invents IDs, or overrides eligibility/limits.

| Responsibility | Owner |
| --- | --- |
| Load CSVs, 8 SQLite DBs, and 30 campaign briefs | Deterministic TS (`better-sqlite3`, `csv-parse`) |
| Enforce `as_of`, latest snapshot selection, `effective_on`, `eligible = 1`, `stage = 'outcome'` | Deterministic TS |
| Parse request `question` & `ad_limits.reason` for custom commercial overrides (per-ad values, discrete block quotes, test pricing, slot dates, capacity/lag) | LLM structured parser (Zod-validated) + deterministic regex guardrails |
| Compute primary & secondary metrics, projections (`floor`), ranking, greedy or discrete allocation, budget reconciliation | Deterministic TS |
| Inspect copy, images (single + carousel), and video keyframes (`ffmpeg`) when needed for decisions/tests | Multimodal LLM (cached per `media_path` / `ad_id`) |
| Draft `creative_recommendations_json`, `comparisons_json` prose, `evidence_refs_json` details, and `rationale` from grounded IDs & pre-computed numbers | LLM structured generator (Zod-validated against retrieved IDs) |
| Independently re-verify retrieval, cutoff compliance, arithmetic, constraints, citations, and reasoning | Independent Deterministic Evaluator (`code/evaluation/main.ts`) |

---

## 2. Folder Layout (`code/`)

Because `code/` is archived directly into `code.zip` (per `README.md` and `SUBMISSION.md`), all runnable code, tests, dependencies, prompts, traces, and reports live inside `code/`:

```text
code/
├── package.json                  # better-sqlite3, csv-parse, zod, p-limit, vitest, tsx, typescript, ffmpeg-static
├── tsconfig.json
├── README.md                     # Setup, single command to reproduce output.csv & evals, design notes
├── .env.example                  # Documented env var names (NO secrets)
├── src/
│   ├── cli.ts                    # Main entry point -> generates ../output.csv + traces + usage_report.md
│   ├── types.ts                  # Zod schemas & TypeScript types for all DB tables, parsed rules, & output JSON
│   ├── db/
│   │   ├── connections.ts        # Read-only better-sqlite3 handles for all 8 DBs
│   │   └── loaders.ts            # CSV + campaign brief loaders
│   ├── retrieval/
│   │   ├── brief.ts              # Campaign brief lookup
│   │   ├── scopes.ts             # Case scopes (eligible vs ineligible) & peer benchmark scopes
│   │   ├── performance.ts        # Deliveries, as_of-filtered outcome/secondary snapshots, measurement_definition checks
│   │   ├── limits.ts             # ad_limits filtered by reported_on <= as_of & effective_on <= as_of
│   │   ├── ab_tests.ts           # Completed A/B tests, arm pooling, delivery-to-arm mapping
│   │   └── creatives.ts          # Ads catalog, newline-split media_path, video_segment_metrics
│   ├── llm/
│   │   ├── client.ts             # Provider wrapper (env API key), p-limit concurrency, retries, token/cost logger
│   │   ├── request_parser.ts     # Extracts structured rule overrides from question + ad_limits.reason
│   │   ├── creative_analyzer.ts  # Text/image/video keyframe (ffmpeg) inspection, cached by media hash / ad_id
│   │   └── narrative_writer.ts   # Grounded writer for creative_recommendations, comparisons, evidence_refs, rationale
│   ├── engine/
│   │   ├── metrics.ts            # Deterministic CPO, net_value, MCO, secondary rates, projections, 2dp rounding
│   │   ├── allocator.ts          # Greedy allocator + discrete single-block selector + budget reconciliation
│   │   ├── test_feasibility.ts   # Deterministic test cost (arms + fees), available_for_test_usd, fits_budget, fits_deadline
│   │   └── pipeline.ts           # Orchestrates per-case trace capture and output row assembly
│   └── utils/
│       ├── csv_writer.ts         # UTF-8, LF line endings, compact single-line JSON formatter
│       └── cache.ts              # Persistent disk cache for creative/media & parsed request overrides (excluded from zip or clean)
├── tests/                        # Vitest unit & integration tests (retrieval, metrics, allocator, creative, evaluator)
├── evaluation/
│   ├── main.ts                   # Independent evaluator (re-queries SQLite directly, does NOT import engine/metrics.ts)
│   ├── evaluation.md             # Generated: one verdict per scored case_id (500 rows)
│   └── usage_report.md           # Generated: provider, model, calls, input/output tokens, total & avg cost
└── traces/                       # Generated: per-case scored agent traces (included in code.zip)
```

*(Note: empty placeholder files `code/main.py` and `code/evaluation/main.py` can remain or be replaced with README-documented TS entry points `npm run generate` / `npm run evaluate`, or thin wrappers if desired—we will keep `code/README.md` explicit.)*

---

## 3. Data Flow Per Request (`case_id`)

1. **Retrieve (`retrieval/`):**
   - Load request row + campaign brief (`campaign_id`).
   - Fetch `case_scopes` for `case_id` (`eligible=1` vs `eligible=0`) and, if `question` mentions peer/competitor/benchmark, comparable peer scopes (`case_id IS NULL`).
   - Fetch `delivery_report` for those scopes; group multi-delivery `(scope_id, ad_id)` pairs cleanly.
   - Fetch `outcome_reports` (`reported_on <= as_of`, `stage = 'outcome'` & `stage = 'funnel'` separately for context), `secondary_reports` (`reported_on <= as_of`), `ad_limits` (`reported_on <= as_of && effective_on <= as_of`), `ab_tests` (`reported_on <= as_of`), and `video_segment_metrics` (`reported_on <= as_of`).
2. **Parse Request Constraints (`llm/request_parser.ts`, cached per `case_id`):**
   - Extracts only when present in `question` or `ad_limits.reason`:
     - `allocation_mode`: `'greedy'` (default) vs `'single_block'` (`"at most one complete block"`, `"full-budget alternatives"`).
     - `per_ad_unit_value`: `{ ad_id, value_usd, effective_on }` (checked deterministically against `as_of`!).
     - `block_quotes`: `{ ad_id | scope_id, quote_usd }` and whether `whole_outcome_projection` (`floor(...)`) applies.
     - `test_spec`: `{ arm_cost_usd, setup_fee_usd, slot_date, daily_capacity, delivery_days, review_days, min_recipients }` + whether a creative/test/peer response is requested.
     - `needs_media_inspection`: boolean (only true when creative copy/image/video/opening-shot/peer-creative details affect the decision).
3. **Compute Metrics & Allocate (`engine/`):**
   - Deterministic engine computes `decision_metrics_json` for all `(ad_id, scope_id)` in `eligible = 1` scopes (with `null` + `pending` when unsettled, `unavailable` when denominator is 0 or definition invalid).
   - Evaluates secondary gate (`<=` or `>=`), hard limits (`max_spend_usd = 0`, `remaining_capacity = 0`), and `effective_on <= as_of`.
   - Runs either **greedy allocator** (default, verified 37/37 on samples) or **discrete single-block allocator** (when specified by request), computing `allocations_json` and `unallocated_budget_usd` (`sum + unallocated === budget_usd`).
   - Computes `test_feasibility` (`estimated_cost_usd`, `available_for_test_usd = unallocated_budget_usd`, `fits_budget`, `fits_deadline`).
4. **Analyze Creatives (Conditional & Cached, `llm/creative_analyzer.ts`):**
   - Triggered **only** when `needs_media_inspection` is true (or `video_segment_metrics` / `ab_tests` / peer ads require visual or copy grounding).
   - For `.jpg` (including multi-file carousels): sends image(s) + `ad_copy` + `cta` once per unique `ad_id` (cached).
   - For `.mp4`: uses `ffmpeg-static` to extract keyframes (e.g., 1 fps + exact frames around `video_segment_metrics` segment boundaries) and caches the timestamped scene breakdown per `.mp4` file (only **28** `.mp4` files total in the entire dataset!).
5. **Synthesize Explanations & Assemble Row (`llm/narrative_writer.ts` + TS assembler):**
   - `allocations_json`, `unallocated_budget_usd`, `decision_metrics_json`, numeric fields of `comparisons_json`, and core IDs in `evidence_refs_json` are **locked by deterministic code**.
   - LLM generates only the grounded textual descriptions (`rationale`, `creative_recommendations_json` scene/copy suggestions grounded in cached media analysis, `comparisons_json` arms/varied/held_fixed/finding/decision_rule, and `evidence_refs_json` detail notes).
   - Zod + deterministic ID-validator rejects/retries if any cited `ad_id`, `scope_id`, `report_id`, `comparison_id`, or `segment_report_id` is not in the retrieved evidence bundle.
6. **Independent Evaluation (`code/evaluation/main.ts`):**
   - Opens the raw SQLite DBs & CSVs independently (zero shared math imports from `src/engine/`).
   - Re-checks `as_of` cutoff compliance, scope eligibility, secondary limit pass/fail, budget reconciliation, test math (`fits_budget` / `fits_deadline`), ID grounding of every `evidence_refs_json` entry, and consistency of `rationale` / `comparisons_json` with computed facts.
   - Writes `evaluation/evaluation.md` (1 verdict per `case_id`) and `evaluation/usage_report.md`.

---

## 4. Model Choice & Token / Cost Estimate (500 Scored Requests)

- **Recommended Primary Model:** `gemini-2.5-flash` (via Google Gemini API, `GEMINI_API_KEY`) or `gpt-4o-mini` (via OpenAI API, `OPENAI_API_KEY`).
  - Why: Native multimodal support (handles text + `.jpg` carousels + extracted `.mp4` keyframes in one API), fast JSON structured output, very low cost for 500 cases.
  - Optional escalation: Use a stronger reasoning/vision model (e.g. `gemini-2.5-pro` or `gpt-4o`) *only* for the ~28 unique `.mp4` videos and any cases flagged by the evaluator.

### Token & Cost Estimate for 500 Scored Requests (with per-ad/media caching & `p-limit`)

| Stage | Calls (500 cases) | Est. Input Tokens | Est. Output Tokens | Notes |
| --- | ---: | ---: | ---: | --- |
| 1. Request & Limit Rule Parser | 500 | ~350,000 | ~90,000 | ~700 in / ~180 out per request |
| 2. Media / Creative Analysis (cached) | <= 88 unique files (60 jpg + 28 mp4) | ~120,000 | ~35,000 | Cached per unique `ad_id`/media; ~60% of cases don't need media |
| 3. Grounded Narrative & JSON Writer | 500 | ~650,000 | ~200,000 | ~1,300 in / ~400 out per request |
| **Total (500-case run)** | **~1,088** | **~1,120,000** | **~325,000** | Plus ~10-15% buffer for retries / sample dev run |

- **Estimated Cost (`gemini-2.5-flash` at ~$0.30/1M input, ~$2.50/1M output):** **~$1.15** for the full 500-case run (~$0.0023/case).
- **Estimated Cost (`gpt-4o-mini` at ~$0.15/1M input, ~$0.60/1M output):** **~$0.36** for the full 500-case run (~$0.0007/case).
- **Estimated Cost (`gpt-4o` at ~$2.50/1M input, ~$10.00/1M output):** **~$6.05** for the full 500-case run (~$0.012/case).
- *(Sample dev/test run on 37 samples is ~7.4% of full run: **~$0.03 – $0.09** on Flash/mini.)*
