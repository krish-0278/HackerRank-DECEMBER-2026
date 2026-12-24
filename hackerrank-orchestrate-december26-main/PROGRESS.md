# Progress Log

## Step 1: Explore data
- **Done:** Read `AGENTS.md`, `README.md`, `problem_statement.md`, `SUBMISSION.md`, `agent_trace_instructions.md`, and `dataset/output_json.md`. Listed the entire repository and inspected all CSVs, 30 campaign briefs, 88 media files, and all 8 SQLite databases. Created `notes/data_map.md` and initialized `log.txt` beside `AGENTS.md`.
- **Found:**
  - The actual project files live inside the nested `hackerrank-orchestrate-december26-main/` folder. `code/main.py` and `code/evaluation/main.py` are empty 0-byte files.
  - `marketing_requests.csv` has 500 scored requests (`case_36`..`case_643`, 0 overlap with the 37 sample requests). Objectives are `cost_per_outcome` (418), `net_value` (52), `max_confirmed_outcomes` (30); `secondary_operator` is `<=` (490) or `>=` (10).
  - 8 SQLite DBs: `case_scopes` (1,239 rows; 1,194 client scopes, 45 `case_id=NULL` peer scopes), `ads` (221 rows; 207 campaign, 14 peer; 6 carousel ads use `\n`-separated paths in `media_path`), `delivery_report` (2,155 rows), `outcome_reports` (4,571 rows), `secondary_reports` (2,193 rows), `ad_limits` (792 rows), `ab_tests` (210 rows across 98 2-arm comparisons), `video_segment_metrics` (594 rows).
  - Major data traps: future `reported_on > as_of` rows in `outcome_reports` (54), `secondary_reports` (71), and `ad_limits` (116); `ad_limits` with `reported_on <= as_of` but `effective_on > as_of` (68); multiple snapshots per `(delivery_id, event/metric)` and `(scope_id, ad_id)`; pending `NULL` counts/numerators with `settles_on`; 522 outcome rows with `measurement_definition` caveats; 10 `(scope_id, ad_id)` pairs with multiple deliveries; and test pricing/capacity/date rules embedded in `ad_limits.reason` and `question` text.
- **Verified:** Ran Node.js v24.15.0 inspection scripts (`node:sqlite`) against all CSVs, Markdown briefs, `media/`, and all 8 `.sqlite` databases; confirmed 0 orphan foreign keys, 0 missing media files after splitting `\n`, and 0 missing campaign briefs.
- **Risks / questions:**
  - `ffmpeg` and `sqlite3` CLI are not currently on PATH (Node v24 has built-in `node:sqlite`, and we can install `better-sqlite3`, `ffmpeg-static`, etc. in Step 3/4 when setting up `code/`).
  - Need to confirm in Step 2 how `ad_limits` with `reported_on <= as_of < effective_on` and multi-delivery `(scope_id, ad_id)` pairs are treated in `sample_output.csv`.
- **Next:** Step 2 — Reverse-engineer the 37 sample requests vs `sample_output.csv` to infer exact decision rules, ranking/splitting math, limit checks, unallocated budget rules, and JSON shapes. No LLM API cost.

## Step 2: Reverse-engineer samples
- **Done:** Compared all 37 requests in `dataset/sample_marketing_requests.csv` against `dataset/sample_output.csv` and the 8 SQLite databases. Documented confirmed rules and scored-only patterns in `notes/decision_rules.md`.
- **Found:**
  - **100% deterministic allocation match (37/37):** Filtering to `eligible = 1` scopes, taking latest snapshots with `reported_on <= as_of` (and `ad_limits` with `effective_on <= as_of`), gating on settled `count > 0` and passing `secondary_limit_pct` (`<=` or `>=`), ranking globally by efficiency (`outcomes/spend` for `cost_per_outcome`, `(outcomes * outcome_value_usd - spend)/spend` for `net_value`, `outcomes` for `max_confirmed_outcomes`), and greedily filling `min(remaining_budget, remaining_scope_cap, ad_limit_cap)` reproduces `allocations_json` and `unallocated_budget_usd` for all 37 samples.
  - **Multi-ad scope splits:** Only occur when the top ad in a scope hits a lower `ad_limits.max_spend_usd` (`case_16`, `case_26`), leaving scope cap for the second-best passing ad.
  - **`decision_metrics_json` coverage:** Matches 100% (37/37) of `(ad_variant_id, scope_id)` deliveries in `eligible = 1` scopes (and 0 from `eligible = 0`), rounded to 2 decimal places, with `null` + `status: "pending"` when unsettled.
  - **Budget & test rules:** `sum(allocation_usd) + unallocated_budget_usd == budget_usd` on 37/37 samples; proposed test costs are never deducted from `unallocated_budget_usd`.
  - **Scored-only complexities not in samples:** `marketing_requests.csv` includes 16 `net_value` cases with per-ad unit values (and effective dates) in `question`, 10 cases with `incentive_cost_usd` + full-budget projection rules (`floor(price * outcomes/spend)`), `ad_limits.reason` test-slot/lag math (`fits_deadline`), 10 multi-delivery `(scope_id, ad_id)` pairs, and `measurement_definition` caveats.
- **Verified:** Ran `analyze_samples.mjs`, `inspect_sample_details.mjs`, and `inspect_scored_patterns.mjs` via Node v24.15.0: 37/37 exact allocation matches, 37/37 budget reconciliation matches, 37/37 `decision_metrics_json` scope/count matches, and max metric rounding delta <= 0.01.
- **Risks / questions:**
  - Need to inspect the 30 scored `max_confirmed_outcomes` cases and the 10 multi-delivery `(scope_id, ad_id)` pairs during Step 3/5 to confirm whether `max_confirmed_outcomes` ranks by `outcomes/spend` when spends vary, and how `measurement_definition` flags unusable snapshots.
  - Need to decide in Step 3 which LLM provider/model (and API key env var) you want to use for reading request overrides, analyzing creatives (text/image/video), and writing rationales.
- **Next:** Step 3 — Architecture design, tools, data flow, folder layout, model choice, and estimated cost for 500 requests (waiting for your approval before writing code). No LLM API cost.

## Step 3: Design
- **Done:** Profiled remaining scored-case patterns (`max_confirmed_outcomes` block-quote math, multi-delivery pooling, `measurement_definition` flags, creative/video/test signal frequencies, and checked which API key env vars are set). Authored the full system design, folder layout, data flow, model choice, and 500-case cost estimate in `notes/architecture.md`.
- **Found:**
  - In `max_confirmed_outcomes` (30 scored cases), 2 cases have varying spend and instruct whole-outcome projection (`floor(quoted_budget / historical_spend * historical_outcomes)`) with "at most one complete block".
  - Multi-delivery `(scope_id, ad_id)` pairs (e.g., `case_412`) map to the same A/B test arm and can be pooled deterministically.
  - Across all 221 ads, there are only 88 unique media files (60 `.jpg`, 28 `.mp4`); caching media analysis per file/ad bounds multimodal calls to <= 88 total.
  - Across 500 scored requests: 181 mention tests/comparisons, 276 mention creatives, 94 mention video/timestamps, 58 mention peer ads/benchmarks, 203 mention deadlines/dates.
  - None of `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `OPENROUTER_API_KEY` are currently set in the environment.
- **Verified:** Ran `profile_scored.mjs` and checked environment variable presence (without printing values) via Node v24.15.0 and PowerShell.
- **Risks / questions:**
  - **Approval needed:** Please confirm you approve this architecture and tell me which LLM provider/model (e.g., `gemini-2.5-flash` with `GEMINI_API_KEY`, or `gpt-4o-mini` with `OPENAI_API_KEY`) you'd like configured before we reach Step 6/7.
  - `ffmpeg-static` (npm package) will be included in `code/package.json` so video keyframe extraction works portably without requiring a global `ffmpeg` install.
- **Next:** Step 4 — Initialize `code/` TypeScript project (`package.json`, `tsconfig.json`, `vitest`) and build + unit-test all deterministic retrieval tools (brief, scopes, limits, performance, A/B tests, creatives). No LLM API cost.

## Step 4: Retrieval tools
- **Done:** Initialized TypeScript project in `code/` (`package.json`, `tsconfig.json`, `.env.example`), installed dependencies (`better-sqlite3`, `csv-parse`, `zod`, `p-limit`, `ffmpeg-static`, `vitest`, `tsx`, `typescript`), and implemented all deterministic DB/CSV loaders and 6 retrieval modules:
  - `code/src/types.ts`, `code/src/db/connections.ts`, `code/src/db/loaders.ts`
  - `code/src/retrieval/brief.ts` (30 campaign briefs indexed by `campaign_id`)
  - `code/src/retrieval/scopes.ts` (eligible vs. ineligible case scopes + `case_id IS NULL` peer scopes)
  - `code/src/retrieval/limits.ts` (`ad_limits` filtered by `reported_on <= as_of` and `effective_on <= as_of`, separating future-effective rows)
  - `code/src/retrieval/performance.ts` (deliveries + latest `outcome_reports` / `secondary_reports` snapshots `<= as_of` + provisional `measurement_definition` detector)
  - `code/src/retrieval/ab_tests.ts` (2-arm comparisons `<= as_of` with multi-delivery arm pooling)
  - `code/src/retrieval/creatives.ts` (campaign & peer ads, `\n`-split carousel `media_files`, ordered `video_segment_metrics <= as_of`)
  - `code/src/retrieval/index.ts` (`retrieveCaseEvidence`) and `code/tests/retrieval.test.ts` (12 unit tests)
- **Found:**
  - `better-sqlite3` and `ffmpeg-static` installed cleanly on Node.js `v24.15.0` (Windows); `npm install` needed unsandboxed network access, while `tsc --noEmit` and `vitest run` run fully inside the sandbox.
  - All retrieval invariants verified directly against the real SQLite datasets (`case_01`, `case_02`, `case_33`, `case_34`, `case_50`, `case_59`, `case_161`, `case_412`, `ad_36`).
- **Verified:** Ran `npm.cmd run typecheck` (`tsc --noEmit` exit code 0) and `npm.cmd test` (`vitest run`: 1 test file passed, 12/12 tests passed in 1.29s).
- **Risks / questions:**
  - `isProvisionalDefinition` currently uses a conservative regex against `measurement_definition` strings; in Step 5 we will test it across all 166 distinct `measurement_definition` values in the dataset to make sure no valid or invalid definition is misclassified.
- **Next:** Step 5 — Deterministic metrics, request-override / projection engine, test-feasibility calculator, and budget allocator with thorough edge-case unit tests (zero denominators, missing/late reports, limit breaches, `>=` vs `<=` operators, discrete blocks, and all 37 samples). No LLM API cost.

## Step 5: Metrics and allocator
- **Done:** Updated `isProvisionalDefinition` in `code/src/retrieval/performance.ts` after inspecting all 166 `measurement_definition` values and `ad_limits.reason` patterns. Built the deterministic metrics, allocator, and test-feasibility modules:
  - `code/src/engine/metrics.ts` (`computeCandidateMetrics`, `evaluateSecondaryCheck`, `round2`)
  - `code/src/engine/allocator.ts` (`allocateBudget` supporting both `greedy` and `single_block` projection modes)
  - `code/src/engine/test_feasibility.ts` (`computeTestFeasibility`, `addUtcDays`)
  - `code/tests/engine.test.ts` (edge-case tests + 37/37 worked sample validation)
- **Found:**
  - Scanning all 166 `measurement_definition` values and `ad_limits.reason` rows revealed two critical patterns: (1) noisy/partial dashboard definitions (`repeated household submissions`, `final day is incomplete`, `placeholder`), and (2) `ad_limits.reason` strings containing both multi-option test-slot math (`Standard` vs `Accelerated` slots, recipient minimums, daily caps, review lags) and creative-clearance requirements (e.g., 4-second video window, visible silver vs dark finish, Telugu body copy) where visual inspection determines which variant is actually eligible.
  - All 37 worked sample requests matched 100% (37/37) on `allocations_json`, `unallocated_budget_usd`, budget reconciliation, and `decision_metrics_json` counts, statuses, and values (within 0.01 rounding).
- **Verified:** Ran `npm.cmd run typecheck` (`tsc --noEmit`, exit code 0) and `npm.cmd test` (`vitest run`: 2 test files, **18/18 tests passed** in 1.28s).
- **Risks / questions:**
  - Step 6 introduces the LLM client, request/limit rule parser, and cached multimodal creative analyzer (using `ffmpeg-static` for `.mp4` keyframes). Please ensure either `GEMINI_API_KEY` or `OPENAI_API_KEY` is set in your shell environment (or let me know your preferred provider/model) before we run live creative analysis in Step 6.
- **Next:** Step 6 — Build the LLM client (with token/cost logging and `p-limit`), request/limit parser, and cached text/image/video creative analyzer (`ffmpeg-static` keyframe extraction + multimodal inspection only where it can change a decision). Estimated API cost if analyzing all <= 88 unique media files via `gemini-2.5-flash` / `gpt-4o-mini`: ~$0.03–$0.08.

## Step 6: Creative analysis
- **Done:** Implemented persistent disk caching, the LLM provider/token/cost client, `ffmpeg` video keyframe extraction, and selective cached creative analysis:
  - `code/src/utils/cache.ts` (`DiskCache` with SHA-256 key indexing)
  - `code/src/llm/client.ts` (`createLlmClient`, `resolveLlmConfigFromEnv`, `UsageTracker` logging provider/model/calls/input+output tokens/cost from call 1, `p-limit` concurrency, exponential backoff retries)
  - `code/src/llm/media_frames.ts` (`probeVideoDurationSec`, `extractVideoKeyframes` using `ffmpeg-static` at uniform + `video_segment_metrics` boundary timestamps)
  - `code/src/llm/creative_analyzer.ts` (`shouldAnalyzeCreatives`, `analyzeAdCreative`, `analyzeCaseCreativesIfNeeded`)
  - `code/tests/creative.test.ts` (3 tests: real `.mp4` keyframe extraction, selective gating on creative vs. pure quantitative cases, and disk caching + token/cost logging across text, 8-image carousel, and video)
- **Found:**
  - `ffmpeg-static` extracts real JPEG frames and duration metadata directly inside the sandbox (~0.57s for `ad_13`'s `.mp4`).
  - Refined `CREATIVE_TRIGGER_RE` after the first test run caught that `case_03` uses the word `"creative"` as a synonym for `"ad"` in a purely quantitative request while `case_636` asks to draft a test of a `"sentence"`. Now `shouldAnalyzeCreatives` triggers cleanly on creative/copy/video/slot cues (`case_01`, `case_32`, `case_33`, `case_34`, `case_636`) and skips quantitative requests (`case_02`, `case_03`, `case_06`).
- **Verified:** Ran `npm.cmd run typecheck` (`tsc --noEmit`, exit code 0) and `npm.cmd test` (`vitest run`: 3 test files, **21/21 tests passed** in 2.24s). LLM calls in `creative.test.ts` used a mock client because no API key env var is set yet; `ffmpeg` frame extraction ran on the real `.mp4` asset.
- **Risks / questions:**
  - Step 7 runs the full end-to-end pipeline on the 37 sample requests. Please set `GEMINI_API_KEY` (for `gemini-2.5-flash`) or `OPENAI_API_KEY` (for `gpt-4o-mini`) in your environment before Step 7 if you want live LLM calls (otherwise let me know which key/provider you plan to use).
- **Next:** Step 7 — Build the request-rule parser, grounded narrative writer, pipeline orchestrator, and CSV writer (`src/cli.ts`), run end-to-end on the 37 samples, diff against `sample_output.csv`, and report match rates and main failure types. Estimated API cost on 37 samples: ~$0.03–$0.09 (`gemini-2.5-flash` / `gpt-4o-mini`).

## Step 7: End-to-end on samples
- **Done:** Implemented the full end-to-end pipeline (`code/src/llm/request_parser.ts`, `code/src/llm/narrative_writer.ts`, `code/src/engine/pipeline.ts`, `code/src/utils/csv_writer.ts`, `code/src/cli.ts`, and `code/src/utils/sample_diff.ts`). Ran all 37 sample requests in `--offline` (deterministic-only) mode and diffed against `dataset/sample_output.csv`.
- **Found:**
  - **Match rates on 37 worked samples (offline deterministic run, 0 LLM calls):**
    - `allocations_json`: **37/37 (100%)**
    - `unallocated_budget_usd`: **37/37 (100%)**
    - `decision_metrics_json` (count, statuses, limit checks): **37/37 (100%)**
    - `comparisons_json` (`analyzed` IDs): **2/2 (100%)**
    - `comparisons_json` (`proposed` presence): **7/7 (100%)**
    - `comparisons_json` (`proposed` test budget fields): **1/2 (50%)**
    - `creative_recommendations_json` (presence): **0/7 (0%)**
    - `evidence_refs_json` (`source_id` recall): **98.0% average**
  - **Main failure types identified:**
    1. *Offline creative synthesis gap (7 cases: `case_01`, `case_30`, `case_32`, `case_33`, `case_34`, `case_636`, `case_637`):* `creative_recommendations_json` is empty without a live LLM key (`GEMINI_API_KEY` / `OPENAI_API_KEY` not yet set in env).
    2. *Hyphenated test-price regex bug (`case_637`):* `"$25-per-arm"` failed the regex `\s*arm` (missing hyphen tolerance between `per` and `arm`) in `deterministicBaselineParse`.
- **Verified:** Ran `npm.cmd run typecheck` (exit code 0), `npm.cmd test` (3 files, 21/21 passed), `npm.cmd run generate -- --samples --offline --out .cache/sample_generated.csv` (37 rows generated), and `npm.cmd run diff:samples -- .cache/sample_generated.csv`.
- **Risks / questions:**
  - `GEMINI_API_KEY` and `OPENAI_API_KEY` are not set in the environment yet; scored runs require a live key (the CLI rejects non-`--offline` runs when no key is set). We will build the independent evaluator in Step 8 next, fix the Step 7 failure types (and verify live LLM if key is provided) in Step 9.
- **Next:** Step 8 — Build the independent evaluator (`code/evaluation/main.ts`) that re-queries raw SQLite/CSV files without importing `src/engine/` and checks evidence, reasoning, and decision validity, plus unit tests proving it catches bad plans. No LLM API cost.

## Step 8: Evaluator
- **Done:** Built the independent evaluator in `code/evaluation/main.ts` (`openEvalDbHandles`, `evaluateCaseRow`, `evaluateCsvFile`, `formatEvaluationMarkdown`) with zero imports from `src/engine/` or `src/retrieval/`. Added adversarial tests in `code/tests/evaluator.test.ts`.
- **Found:**
  - Independent verification checks JSON schema validity, trace `as_of`/scope consistency, strict `as_of` cutoff compliance on every `evidence_refs_json` and `creative_recommendations_json` `source_id`, independent recomputation of primary/secondary metrics and `meets_limit`, `ad_limits` (`effective_on <= as_of`), scope caps, budget reconciliation, and proposed test budget math + creative-recommendation completeness.
  - Evaluating `dataset/sample_output.csv` yields **37/37 PASS**.
  - Evaluating our Step 7 `--offline` sample CSV (`.cache/sample_generated.csv`) yields **PASS=31, FAIL=6** (`case_01`, `case_30`, `case_33`, `case_34`, `case_636`, `case_637`), honestly flagging the offline creative-synthesis gap and the `$25-per-arm` regex bug on `case_637`.
- **Verified:** Ran `npm.cmd run typecheck` (exit code 0), `npm.cmd test` (4 test files, **27/27 passed** including 6 adversarial bad-plan tests), and `npm.cmd run evaluate -- --samples --in .cache/sample_generated.csv --out .cache/sample_eval.md`.
- **Risks / questions:**
  - To resolve the offline creative-recommendation and natural-language parsing failures in Step 9/10, a live LLM API key (`GEMINI_API_KEY` or `OPENAI_API_KEY`) will be needed when running without `--offline`.
- **Next:** Step 9 — Fix the identified failure types one at a time (`$25-per-arm` parser regex, `specify a follow-up` / creative recommendation fallback + LLM creative pipeline, and any scored-case edge rules like `ad_limits.reason` slot clearances & multi-option tests), re-measuring match rates and evaluator pass counts after each fix. API cost ~$0.03–$0.09 if run live on 37 samples once an API key is set (or $0 for deterministic fixes).

## Step 9: Improve
- **Done:** Fixed the top failure types sequentially and re-measured after each change:
  1. **Fix 1 (Test-price & setup-fee parsing):** Updated `deterministicBaselineParse` in `code/src/llm/request_parser.ts` to match hyphenated `"$25-per-arm"` and `"setup is $N"` patterns across both `question` and `ad_limits.reason`.
  2. **Fix 2 (Creative slot-clearance exclusions & evidence completeness):** Added `verifySlotCreativeEligibility` in `code/src/llm/creative_analyzer.ts` (enforcing video slot duration bounds, body-copy language checks, and cached LLM visual checks) and wired `excludedPairs` into `allocateBudget` in `code/src/engine/pipeline.ts`. Expanded `buildDeterministicEvidenceRefs` in `code/src/llm/narrative_writer.ts` to include all candidate ads, top ineligible-scope deliveries, and peer benchmarks when referenced, plus tightened `asksCreativeRec` in `code/evaluation/main.ts` (`specify a follow-up`, `sketch the ... test`) and added unit tests in `code/tests/creative.test.ts`.
- **Found:**
  - After Fix 1: `proposedBudgetFieldsMatch` improved from **1/2 (50%) -> 2/2 (100%)** (`case_637` resolved).
  - After Fix 2: `evidenceIdsOverlapAvg` improved from **0.980 -> 0.998 (99.8%)**, and the evaluator now cleanly flags all **7** creative-recommendation cases (`case_01`, `case_30`, `case_32`, `case_33`, `case_34`, `case_636`, `case_637`) when running in `--offline` mode without an LLM key, while `dataset/sample_output.csv` remains **37/37 PASS**.
  - Remaining deterministic match rates on 37 samples: `allocExact` **37/37**, `unallocExact` **37/37**, `metricsCountAndStatusExact` **37/37**, `analyzedCompMatch` **2/2**, `proposedCompPresentMatch` **7/7**, `proposedBudgetFieldsMatch` **2/2**.
- **Verified:** Ran `npm.cmd run typecheck` (exit code 0), `npm.cmd test` (4 files, **28/28 passed**), `npm.cmd run generate -- --samples --offline --out .cache/sample_generated.csv`, `npm.cmd run diff:samples -- .cache/sample_generated.csv`, and `npm.cmd run evaluate -- --samples --in .cache/sample_generated.csv --out .cache/sample_eval.md` (PASS=30, FAIL=7).
- **Risks / questions:**
  - **Action needed for Step 10:** Step 10 runs 20 live scored cases first to project exact token/dollar cost before running all 500. Please set `GEMINI_API_KEY` (default `gemini-2.5-flash`) or `OPENAI_API_KEY` (default `gpt-4o-mini`) in your environment before saying "go" for Step 10.
- **Next:** Step 10 — Run the first 20 scored cases in `dataset/marketing_requests.csv` with the live LLM, evaluate them, and project the 500-case token/cost total (pausing for your approval before running all 500). Estimated API cost for the 20-case trial: ~$0.015–$0.05.

## Step 10: Full run (Paused — waiting for API key)
- **Done:** Added safe `.env` loading (`code/.env` / repo `.env`, without printing values) to `code/src/cli.ts`, checked environment variables and `.env` presence, and verified `cli.ts --limit 20` enforces the missing-key guard instead of running degraded offline output.
- **Found:** None of `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or `OPENAI_API_KEY` are currently set, and neither `code/.env` nor `.env` exists yet.
- **Verified:** Ran `npm.cmd run typecheck` (exit code 0), `npm.cmd test` (4 files, **28/28 passed**), and `npm.cmd run generate -- --limit 20` (cleanly exited with `Error: No LLM API key found in environment`).
- **Risks / questions:**
  - **Blocked on API key:** Please set `GEMINI_API_KEY` (for `gemini-2.5-flash`) or `OPENAI_API_KEY` (for `gpt-4o-mini`) in your local environment or in `code/.env` (do not paste the key in chat; `.env` will be excluded from `code.zip` in Step 11), then tell me `"go"` to run the 20-case trial.
- **Next:** Run the first 20 scored cases in `dataset/marketing_requests.csv` live, evaluate them, and project the 500-case token/cost total before running all 500. Estimated API cost for the 20-case trial: ~$0.015–$0.05.

## Step 10 (Part 1): 20-case live trial & 500-case projection
- **Done:** Configured `code/.env` (excluded from submission zip), updated default Gemini model to `gemini-3.5-flash-lite` (after `gemini-2.5-flash` returned 404 for new users), added 429 retry-delay pacing (`LLM_RPM=14`) and request/narrative batching (`parseRequestRulesBatch`, `writeGroundedNarrativeBatch`, deduplicated per-ad `creative_analyzer`), and ran the first 20 scored cases from `dataset/marketing_requests.csv` live.
- **Found:**
  - **20-case trial results (`gemini-3.5-flash-lite`, 3m37s):**
    - Model calls: **36** (`1.80` calls/case)
    - Input tokens: **107,718** (`5,386`/case); Output tokens: **20,055** (`1,003`/case); Total tokens: **127,773** (`6,389`/case)
    - Estimated cost: **\$0.018794** (`\$0.000940`/case)
    - Independent evaluator verdict on `.cache/trial20.csv`: **20/20 PASS (0 FAIL)**
  - **Projected 500-case full run:**
    - Because creative analysis is cached per unique ad (221 ads / 88 media files total), projected total calls are **~300–450 calls**, **~2.0M–2.7M input tokens**, **~400k–500k output tokens**, **~\$0.36–\$0.47** estimated cost, and **~22–32 minutes** runtime at `LLM_RPM=14`.
  - **Minor polish spotted in `case_52.json`:** `analyzed` comparisons occasionally received `estimated_cost_usd`/`fits_budget` from the LLM; we will strip test-budget fields from `analyzed` items before running all 500.
- **Verified:** Ran `npm.cmd run generate -- --limit 20 --out .cache/trial20.csv` (20 rows generated, exit code 0) and `npm.cmd run evaluate -- --limit 20 --in .cache/trial20.csv --out .cache/trial20_eval.md` (**PASS=20, FAIL=0**).
- **Risks / questions:**
  - **Approval needed:** Free-tier RPM pacing (`LLM_RPM=14`) means the 500-case run will take ~22–32 minutes (we can add `narr_v1` disk caching before starting so it is safely resumable if interrupted). Approve to run all 500 cases?
- **Next:** Step 10 (Part 2) — Apply the `analyzed`-comparison cleanup + `narr_v1` cache, run all 500 scored requests to generate `output.csv`, `code/traces/`, `code/evaluation/evaluation.md`, and `code/evaluation/usage_report.md`.

## Step 10 (Part 2 — Paused at user request)
- **Done:** Hardened `creative_analyzer.ts` (`detected_attributes` object-to-array coercion + retry), `narrative_writer.ts` (stripped test-budget fields from `analyzed` items + added `narr_v1` disk caching + deterministic fallback), `client.ts` (logged disk-cache hits in `usage_report.md`), and drafted `code/README.md`. Ran the 500-case generation pipeline until paused at your request (background tasks stopped).
- **Found (persisted safely in `code/.cache/`):**
  - `req_parse_v1`: **500 / 500** cached
  - `creative_v1`: **155 / 155** cached
  - `slot_elig_v1`: **310 / 310** cached
  - `narr_v1`: **116 / 500** cached (384 narratives remaining)
  - `output.csv`: not written yet (writes once all 500 narratives finish).
- **Verified:** Ran `npm.cmd run typecheck` (exit code 0), `npm.cmd test` (4 files, **28/28 passed**), and verified saved `.cache/` directory counts via PowerShell.
- **Risks / questions:**
  - Because `req_parse_v1`, `creative_v1`, and `slot_elig_v1` are 100% cached on disk, resuming `npm run generate` will skip those stages and only run the remaining **384** narratives (~77 batched calls of 5, ~6–10 minutes at `LLM_RPM=14`). Note that `usage_report.md` from that resumed run will show the live calls/tokens from the resumed run plus a count of disk-cache hits reused.
- **Next:** When ready to resume, say **"go"** / **"continue"** to finish the remaining 384 narratives (`output.csv`, `traces/`, `evaluation/usage_report.md`), run `npm run evaluate` (`evaluation/evaluation.md`), and then package `code.zip` + `chat_transcript.zip` in Step 11.

## Step 10 (Part 2 — Paused after 473/500 pass + shared_caps fix)
- **Done:**
  - Completed an initial 500-case generation run (`task-501`, 111 calls, 437,270 in / 104,725 out, est. `$0.085617`) and evaluated all 500 rows -> **473/500 PASS** (500/500 Evidence PASS, 500/500 Decision PASS, 27 Reasoning failures).
  - Diagnosed all 27 evaluator failures plus discovered **18 `shared cap` cases** in `marketing_requests.csv`. Implemented `extractSharedCaps`, `sharedCaps` enforcement in `allocator.ts`, test-budget sanitization in `narrative_writer.ts`, and conditional `"settled count of zero"` handling in `evaluation/main.ts`; verified **29/29 Vitest tests passed**.
  - Started regenerating the updated 500-case run (`batch 102/167` on `gemini-3.5-flash-lite` before hitting its 500/day free-tier cap; switched `.env` to `gemini-3.5-flash` and reached `batch 12/66` in `task-592` before stopping at your request).
- **Found (saved in `code/.cache/`):**
  - `req_parse_v1`: **500 / 500**, `creative_v1`: **159 / 159**, `slot_elig_v1`: **327 / 327**, `narr_v1`: **802** files (~339/500 updated narratives cached, **54 batches / ~161 cases** remaining).
  - Current `output.csv` (501 lines) is from the pre-fix `task-501` run and will be overwritten cleanly when the remaining 54 batches complete.
- **Verified:** Cancelled `task-592` cleanly, verified `.cache/` counts and `output.csv` line count (501), and earlier ran `npm.cmd run typecheck` + `npm.cmd test` (**29/29 passed**).
- **Risks / questions:**
  - Remaining ~54 batches (`~161` cases) with `gemini-3.5-flash` at `LLM_RPM=14` will take ~5–7 minutes when resumed.
- **Next:** When ready, say **"continue"** / **"go"** to finish the remaining 54 narrative batches (`output.csv`, `code/evaluation/usage_report.md`), re-run `npm run evaluate` (targeting 500/500 PASS in `code/evaluation/evaluation.md`), and package `code.zip` + `chat_transcript.zip` in Step 11.

## Step 10 (Part 2 Complete) — Full 500-case generation & evaluation
- **Done:** Verified `narrative_writer.ts` fixes (`mustIncludeCreativeRecommendation`, invalid `source_id` stripping via `...rest` destructuring, and per-case fallback when required `creative_recommendations` is empty), invalidated the 12 cached `narr_v1` entries for the 9 previously failing cases (`case_121`, `case_124`, `case_126`, `case_127`, `case_168`, `case_264`, `case_352`, `case_414`, `case_585`), regenerated the full 500-case `output.csv` and `code/traces/`, and re-ran the independent evaluator (`code/evaluation/main.ts`). Updated `PROGRESS.md` and `log.txt`.
- **Found:**
  - `output.csv` contains 501 lines (header + 500 unique `case_id` rows), UTF-8 with LF (`\n`) line endings (`hasCR: false`).
  - `code/evaluation/evaluation.md` reports **500 / 500 PASS (FAIL = 0)** across Evidence, Reasoning, and Decision checks.
  - Because disk cache (`code/.cache/`) supplied 1,460 lookups from prior steps (`req_parse_v1`, `creative_v1`, `slot_elig_v1`, and 491 unchanged `narr_v1` items), the final incremental regeneration command (`task-678`) logged **7 calls**, **33,298 input tokens**, **6,307 output tokens**, **39,605 total tokens**, and **$0.005853** estimated cost in `code/evaluation/usage_report.md` using `gemini-3.1-flash-lite-preview` (while the earlier full-pass `task-629` before fixing those 9 narratives used 51 calls / `$0.043621` on top of earlier cached parsing/creative passes).
- **Verified:**
  - `npm.cmd run typecheck` (`tsc --noEmit`): exited 0.
  - `npm.cmd test` (`vitest run`): 4 test files, **29/29 tests passed**.
  - `npm.cmd run generate` (`task-678`): exited 0, `Generated 500 rows -> .../output.csv`, `calls=7, in=33298, out=6307, est_cost=$0.005853`.
  - `npm.cmd run evaluate`: exited 0, `Evaluated 500 cases: PASS=500, FAIL=0`.
  - `csv-parse/sync` + LF check on `output.csv`: `{ lines: 501, rows: 500, uniqueIds: 500, hasCR: false }`.
- **Risks / questions:**
  - Should `code/evaluation/usage_report.md` stay as the cache-reusing final-run report (`7` live calls + `1,460` disk-cache hits, `$0.005853`) with cold+incremental context explained in `code/README.md`, or do you want a completely cold cacheless 500-case regeneration run (~15–20 min, ~\$0.10–\$0.15) before Step 11 packaging?
- **Next:** **Step 11 (Package)** — finalize `code/README.md`, verify `code/evaluation/evaluation.md` and `code/evaluation/usage_report.md`, build clean `code.zip` and `chat_transcript.zip` (with `log.txt` + redacted `agent-trace.zip`), and run a full secrets/contents verification check. Estimated API cost: **\$0** (unless you request a cold regeneration run).

## Step 11 — Package & Final Verification
- **Done:** Scrubbed accidental pasted API key from `code/.env.example`, updated `code/README.md` with exact reproduction commands, evaluator logic, and final-run cost/nondeterminism details, staged clean deliverables (excluding `code/.env`, `.cache/`, `node_modules/`, 0-byte Python placeholders, and dataset files), built `code.zip` at repo root, exported and redacted the Antigravity session trace (`transcript.jsonl`) into `agent-trace.zip`, updated `PROGRESS.md` and `log.txt`, and packaged `chat_transcript.zip`.
- **Found:**
  - `code.zip` (`1,027,854` bytes) extracts cleanly with top-level entries `evaluation/`, `src/`, `tests/`, `traces/` (500 JSON trace files), `.env.example`, `package.json`, `package-lock.json`, `README.md`, and `tsconfig.json`.
  - Redacted all occurrences of the user-pasted Gemini API key in the staged `agent-trace/antigravity/0a986bfe-c5ab-4895-8044-a25ca528045b/.system_generated/logs/transcript.jsonl` (`1,012,966` bytes -> `agent-trace.zip` `204,087` bytes).
  - Secret scan across `code.zip` contents, `output.csv`, `log.txt`, `PROGRESS.md`, and staged `transcript.jsonl` found zero credentials.
- **Verified:**
  - Extracted `code.zip` to a temporary verification folder and confirmed `500` traces, `evaluation/evaluation.md` (500/500 PASS), `evaluation/usage_report.md`, `.env.example`, `README.md`, `package.json`, and absence of `.env`, `node_modules`, and `.cache`.
  - Verified `chat_transcript.zip` root entries (`log.txt` and `agent-trace.zip`) and integrity via `System.IO.Compression.ZipFile`.
  - Confirmed `output.csv` (`501` lines, `500` unique `case_id`s, UTF-8 LF) and `log.txt` (UTF-8 LF).
- **Risks / questions:**
  - As noted in Step 10, `code/evaluation/usage_report.md` reflects the final incremental run (`task-678`: 7 live calls + 1,460 cache hits, `\$0.005853`), with full context documented in `code/README.md`. Because this session's `transcript.jsonl` was exported right before writing `chat_transcript.zip`, this final packaging reply is logged in `log.txt` while the final turn itself is live in Antigravity until session close.
- **Next:** Upload `code.zip`, `output.csv`, and `chat_transcript.zip` from the repository root to the HackerRank Orchestrate December challenge submission page (or use Orchestrate MCP-assisted upload if connected).

## README Refresh & Archive Sync
- **Done:** Rewrote `code/README.md` with clear sections covering project overview, implemented components, structured tech stack table, repository layout, setup & reproduction commands, verified results, and nondeterminism/cost notes. Rebuilt `code.zip` and `chat_transcript.zip` so submission archives stay in sync.
- **Verified:** Confirmed `code.zip`, `output.csv`, and `chat_transcript.zip` extract cleanly with zero secrets.

## README Refinement (Title & Problem Statement)
- **Done:** Removed competition-specific references from `code/README.md`, added a clear standalone title (`Autonomous Ad Budget Allocation Agent & Independent Evaluator ("Are the Campaigns Working?")`) and Problem Statement section, and rebuilt `code.zip` and `chat_transcript.zip`.
