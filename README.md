# Autonomous Ad Budget Allocation Agent & Independent Evaluator (*"Are the Campaigns Working?"*)

An AI-assisted, deterministically verified marketing decision system and independent audit evaluator built in TypeScript and Node.js. Across **30 client campaigns**, **500 budget requests**, **8 relational SQLite telemetry databases**, historical A/B tests, and **88 multimodal creative assets** (`.jpg` stills/carousels and `.mp4` videos), the agent recommends where to invest each client's advertising budget while enforcing point-in-time cutoffs and strict financial constraints.

---

## Problem Statement

On budget review day, marketing teams face conflicting signals: one ad drives high click volume, another delivers lower-cost fulfilled orders, while results from newer markets are still arriving or measured under provisional definitions.

Across 30 campaigns (each spanning multiple markets, audiences, channels, and ad creative variants), each client request provides:
- A fixed budget (`budget_usd`) and decision deadline (`decision_deadline`) as of a strict reporting cutoff (`as_of`),
- A primary optimization objective (`cost_per_outcome`, `net_value`, or `max_confirmed_outcomes`),
- A secondary guardrail metric and threshold (e.g., keeping return rate `<= 8%` or cost per download within cap), and
- Delivery telemetry, outcome/secondary snapshots, ad/scope spend caps, A/B test arms, peer benchmarks, and creative media assets.

**Objective:** Build an agent and an independent evaluator that:
1. Decides **which ads to fund, where to run them, and how to split the budget** (leaving unsupported spend unallocated rather than forcing weak allocations).
2. Ground every metric, creative recommendation, and A/B test proposal in verified source IDs published on or before `as_of` — never relying on clicks or video engagement alone as qualifying outcomes.
3. Propose cost- and deadline-feasible follow-up A/B tests (clearly stating `arms`, `varied`, `held_fixed`, and the `decision_rule` that would change the plan) and creative briefs where warranted.
4. Independently audit every output decision, calculation, constraint, and cited `source_id` without sharing decision engine code.

---

## What Was Built

1. **Deterministic Retrieval & Point-in-Time Snapshot Engine (`src/db/`, `src/retrieval/`)**
   - Loads request CSVs, 30 campaign briefs, and 8 read-only SQLite databases (`case_scopes`, `ads`, `delivery_report`, `outcome_reports`, `secondary_reports`, `ad_limits`, `ab_tests`, `video_segment_metrics`).
   - Enforces strict `as_of` cutoffs (`reported_on <= as_of`, `effective_on <= as_of`), selects the latest valid snapshot per `(delivery_id, event/metric)`, flags provisional `measurement_definition` changes, and aggregates multi-delivery `(scope_id, ad_id)` telemetry.
   - Separates `eligible = 1` client scopes from ineligible scopes and `case_id IS NULL` peer benchmarks, and extracts completed A/B test arms (`varied` vs. `held_fixed`).

2. **Deterministic Metrics, Constraint Enforcement & Budget Allocator (`src/engine/`)**
   - Evaluates primary objectives (`cost_per_outcome`, `net_value`, `max_confirmed_outcomes`), secondary metric gates (`<=` / `>=` with zero-denominator and pending `null` safeguards), scope spend caps, ad caps, and request-level shared channel/market caps (`shared_caps`).
   - Computes discrete block and greedy whole-outcome (`floor`) allocations with positive net-value gating and exact budget reconciliation (`allocated_budget_usd + unallocated_budget_usd === budget_usd`).
   - Calculates proposed test feasibility (`estimated_cost_usd`, `available_for_test_usd`, `fits_budget`, `fits_deadline`) without deducting proposed test costs from `unallocated_budget_usd`.

3. **Scoped Multimodal LLM & Media Layer (`src/llm/`, `src/utils/`)**
   - **No LLM arithmetic or fabricated IDs:** Language models are strictly scoped to structured extraction, creative interpretation, and grounded narrative synthesis.
   - `request_parser.ts`: Batched extraction (15 cases/call) of custom unit values, effective dates, block rules, shared caps, slot creative constraints, and test pricing/timing parameters.
   - `media_frames.ts` & `creative_analyzer.ts`: Selective inspection of ad copy, `.jpg` stills/carousels, and `.mp4` keyframes (extracted at `video_segment_metrics` boundaries via `ffmpeg-static`) only when creative or placement cues can affect a decision.
   - `narrative_writer.ts`: Batched grounded synthesis (5 cases/call) validated with `zod` schemas and locked to an allowed-`source_id` whitelist, with deterministic fallbacks and disk caching (`.cache/`).

4. **Independent Audit Evaluator (`evaluation/main.ts`)**
   - Opens separate read-only SQLite handles without importing `src/engine/` or `src/retrieval/`.
   - Independently verifies every generated row across **Evidence** (valid `source_id` membership and `reported_on <= as_of`), **Reasoning** (recomputed primary/secondary metrics, provisional caveats, A/B comparisons, test feasibility, conditional `creative_recommendations_json`), and **Decision** (allocations, caps, secondary constraints, whole-unit bounds, and unallocated budget).

---

## Tech Stack

| Layer | Technology / Package | Role |
| --- | --- | --- |
| **Runtime & Language** | Node.js `>= 22` (tested on `v24.15.0`), TypeScript `5.8.2`, `tsx` `4.19.3` | Strict static typing and fast TypeScript CLI execution |
| **Database** | `better-sqlite3` `11.10.0` | Synchronous read-only queries across 8 SQLite telemetry databases |
| **Data & Validation** | `csv-parse` `5.6.0`, `zod` `3.24.2` | CSV ingestion and runtime schema validation for all LLM outputs |
| **Video Processing** | `ffmpeg-static` `5.2.0` | Timestamped JPEG keyframe extraction from `.mp4` creative assets |
| **Concurrency & Cache** | `p-limit` `6.2.0`, JSON DiskCache (`src/utils/cache.ts`) | RPM-aware rate limiting and per-ad / per-case caching |
| **LLM Integration** | Gemini REST API (`gemini-3.1-flash-lite-preview`), OpenAI fallback (`gpt-4o-mini`) | Structured parsing, vision creative inspection, grounded narrative writing |
| **Testing & Audit** | `vitest` `3.1.1`, `tsc --noEmit`, `evaluation/main.ts` | 4 test suites (29 tests) + 500-case independent audit evaluator |

---

## Project Structure

```text
hackerrank-orchestrate-december26-main/
├── code/
│   ├── evaluation/
│   │   ├── evaluation.md         # 500 per-case verdicts (PASS/FAIL) from independent audit
│   │   ├── main.ts               # Independent SQLite-backed evaluator
│   │   └── usage_report.md       # Model calls, input/output tokens, cache hits & cost report
│   ├── src/
│   │   ├── cli.ts                # Entry point generating output.csv, traces/, usage_report.md
│   │   ├── types.ts              # Shared TypeScript interfaces & output schema contracts
│   │   ├── db/                   # SQLite connection manager & CSV/brief loaders
│   │   ├── retrieval/            # Scopes, limits, performance, A/B tests, creatives, brief lookup
│   │   ├── engine/               # Metrics, allocator, test feasibility, end-to-end pipeline
│   │   ├── llm/                  # API client, request parser, ffmpeg keyframes, creative & narrative layers
│   │   └── utils/                # Disk cache, RFC-4180 LF CSV writer, sample diff utility
│   ├── tests/                    # Vitest suites (retrieval, engine, creative/ffmpeg, evaluator)
│   ├── traces/                   # 500 per-case execution & decision trace JSON artifacts
│   ├── .env.example              # Environment configuration template (no secrets)
│   ├── package.json              # Scripts and dependencies
│   ├── package-lock.json         # Locked dependency tree
│   ├── README.md                 # Code module documentation
│   └── tsconfig.json             # TypeScript compiler configuration
├── dataset/                      # Campaign briefs, SQLite databases, creative media & request CSVs
├── notes/                        # Data map, inferred rules, and architecture design docs
├── output.csv                    # Generated 500-case budget allocation plan
└── PROGRESS.md                   # Step-by-step engineering progress log
```

---

## Setup & Reproduction

```bash
cd hackerrank-orchestrate-december26-main/code
npm install
cp .env.example .env
# Edit .env and set GEMINI_API_KEY (tested with LLM_MODEL=gemini-3.1-flash-lite-preview)
```

### Single Command to Reproduce `output.csv`

From `hackerrank-orchestrate-december26-main/code/`, generate `../output.csv`, `traces/`, and `evaluation/usage_report.md` across all 500 requests:

```bash
npm run generate
```

### Testing & Independent Verification

```bash
# Type-check and run all 4 Vitest suites (29 tests)
npm run typecheck
npm test

# Run the independent 500-case evaluator -> evaluation/evaluation.md
npm run evaluate

# Deterministic verification against the 37 worked sample cases (no API key needed)
npm run generate -- --samples --offline --out .cache/sample_generated.csv
npm run diff:samples -- .cache/sample_generated.csv
```

---

## Verification Results, Comparisons & Cost Notes

- **Verified Results:**
  - `npm test`: **29 / 29** tests passed across retrieval, deterministic engine (`37 / 37` exact allocation/budget match against `dataset/sample_output.csv`), `ffmpeg` keyframe extraction + creative caching, and adversarial evaluator checks.
  - `npm run evaluate`: **500 / 500 PASS (`FAIL = 0`)** across all Evidence, Reasoning, and Decision audits in `code/evaluation/evaluation.md`.
- **Comparisons & Peer Benchmarks:**
  - **Completed A/B tests (`ab_tests`):** Arms are filtered by `reported_on <= as_of`, multi-delivery arms are pooled across spend, qualifying outcomes, and secondary numerators/denominators, and `varied` vs. `held_fixed` attributes prevent false creative attribution.
  - **Proposed tests:** Explicitly define `arms`, `varied`, `held_fixed`, and `decision_rule`; pricing and slot timing feasibility are computed deterministically.
  - **Peer benchmarks:** Only comparable `case_id IS NULL` peer scopes are surfaced as benchmark context, never blended into client allocations.
- **Nondeterminism & Cost:**
  - Filtering, metrics, limit checks, and budget math are **100% deterministic**. LLM calls (`temperature: 0`, Zod schema guards, allowed-`source_id` sanitization, and `.cache/` persistence) restrict nondeterminism to wording in narrative fields across cold uncached runs.
  - `code/evaluation/usage_report.md` reflects the final `task-678` generation run (`gemini-3.1-flash-lite-preview`) that produced `output.csv`: **7** live LLM calls + **1,460** disk-cache hits (**33,298** input tokens, **6,307** output tokens, **$0.005853** incremental cost). Cumulative uncached/incremental full-dataset cost across all 500 cases was ~**$0.09–$0.15**.
