# Dataset Map (`dataset/`)

Explored on 2026-12-13 across all CSVs, Markdown campaign briefs, media assets, and 8 SQLite databases inside `hackerrank-orchestrate-december26-main/dataset/`.

---

## 1. Repository & Dataset Overview

- **Workspace layout trap:** The checkout root (`hackerrank-orchestrate-december26-main/`) is nested inside a parent folder of the same name (`C:\Users\Krish Raj\Downloads\hackerrank-orchestrate-december26-main\hackerrank-orchestrate-december26-main\`). `AGENTS.md`, `README.md`, `problem_statement.md`, `code/`, and `dataset/` all live inside the inner folder.
- **Starter files:** `code/main.py`, `code/evaluation/main.py`, `code/evaluation/evaluation.md`, and `code/evaluation/usage_report.md` currently exist as empty (0-byte) placeholders. (Per project rules, our implementation will be TypeScript on Node.js rather than Python.)
- **Media folder:** `dataset/media/` has 39 brand subdirectories containing **88 files** total (**28 `.mp4`**, **60 `.jpg`**).

---

## 2. File & Table Inventory (Schemas, Row Counts, Keys)

### CSV Files

1. **`marketing_requests.csv`** — **500** scored requests (`case_36` .. `case_643`, non-contiguous numbering).
   - Columns: `case_id`, `campaign_id`, `question`, `as_of`, `decision_deadline`, `budget_usd`, `objective`, `success_event`, `outcome_value_usd`, `incentive_cost_usd`, `secondary_metric`, `secondary_operator`, `secondary_limit_pct`
   - Objectives: `cost_per_outcome` (418), `net_value` (52), `max_confirmed_outcomes` (30).
   - `secondary_operator`: `<=` (490), `>=` (10).
   - `outcome_value_usd`: populated on 36 rows (`42.0`: 18, `26.0`: 18), blank on 464 rows.
   - `incentive_cost_usd`: populated on 10 rows (`0.55` to `3.00`), blank on 490 rows.
   - `decision_deadline`: populated on all 500 rows.
   - Distinct `campaign_id`: 30.
2. **`sample_marketing_requests.csv`** — **37** sample requests (`case_01`..`case_35`, `case_636`, `case_637`).
   - **0 overlap** in `case_id` with `marketing_requests.csv`.
   - Objectives: `cost_per_outcome` (34), `net_value` (2), `max_confirmed_outcomes` (1).
   - `secondary_operator`: `<=` (33), `>=` (4).
   - Covers all 30 `campaign_id`s.
3. **`sample_output.csv`** — **37** worked reference plans matched 1-to-1 by `case_id` to `sample_marketing_requests.csv`.
   - Columns: `case_id,allocations_json,unallocated_budget_usd,decision_metrics_json,creative_recommendations_json,comparisons_json,evidence_refs_json,rationale`.
4. **`output.csv`** — Blank submission template (header only, 0 data rows).

### Campaign Briefs (`dataset/campaign_briefs/`)

- **30 Markdown files** (e.g., `amazon.md`, `amul.md`, ..., `target.md`), mapping 1-to-1 to the 30 unique `campaign_id`s across both request CSVs (0 missing briefs).
- Contains campaign goal, primary metric, qualifying outcome definition, total campaign budget, testing allowance, and decision deadline notes.

### SQLite Databases

| Database | Table | Rows | Primary Key / Unique Keys | Foreign / Join Keys |
| --- | --- | ---: | --- | --- |
| `case_scopes.sqlite` | `case_scopes` | 1,239 | PK: `scope_id` | `case_id` (nullable; `NULL` = peer scope) |
| `ads.sqlite` | `ads` | 221 | PK: `ad_id`; UNIQUE `(campaign_id, ad_id)` | `campaign_id` |
| `delivery_report.sqlite` | `delivery_report` | 2,155 | PK: `delivery_id` | `scope_id` -> `case_scopes`, `ad_id` -> `ads` |
| `outcome_reports.sqlite` | `outcome_reports` | 4,571 | PK: `report_id`; UNIQUE `(delivery_id, event, reported_on)` | `delivery_id` -> `delivery_report` |
| `secondary_reports.sqlite` | `secondary_reports` | 2,193 | PK: `report_id`; UNIQUE `(delivery_id, metric, reported_on)` | `delivery_id` -> `delivery_report` |
| `ad_limits.sqlite` | `ad_limits` | 792 | PK: `limit_id` | `scope_id` -> `case_scopes`, `ad_id` -> `ads` |
| `ab_tests.sqlite` | `ab_tests` | 210 | PK: `(comparison_id, arm_id, delivery_id)` | `delivery_id` -> `delivery_report` |
| `video_segment_metrics.sqlite` | `video_segment_metrics` | 594 | PK: `segment_report_id` | `delivery_id` -> `delivery_report` |

#### Column Details

- **`case_scopes`**: `scope_id`, `case_id`, `country`, `region`, `audience`, `platform`, `channel`, `device`, `os`, `language`, `age_band`, `eligible` (`0`/`1`/`NULL`), `max_spend_usd` (`REAL`, nullable).
  - 1,194 client scopes (`case_id IS NOT NULL`, spanning all 537 cases = 500 scored + 37 sample; 1 to 4 scopes per case; 726 `eligible=1`, 468 `eligible=0`; 80 `eligible=1` rows have `max_spend_usd IS NULL`, meaning uncapped at scope level).
  - 45 peer scopes (`case_id IS NULL`, `eligible IS NULL`, `max_spend_usd IS NULL`).
- **`ads`**: `ad_id`, `campaign_id`, `ad_copy`, `cta`, `media_path`, `ad_source` (`'campaign'` 207 / `'peer'` 14), `brand`.
  - `ad_copy` is NULL/empty on 3 rows; `cta` is NULL/empty on 18 rows; `media_path` is empty string on 8 rows (text-only ads).
- **`delivery_report`**: `delivery_id`, `scope_id`, `delivery_date`, `impressions`, `clicks`, `interactions`, `video_starts`, `spend_usd`, `ad_id`.
  - 0 orphan `scope_id`, 0 orphan `ad_id`, 0 zero-impression rows, 0 zero-spend rows.
  - 45 peer deliveries (all in `case_id IS NULL` scopes); 2,110 client deliveries (all in `case_id IS NOT NULL` scopes, and 0 cross-campaign mismatches).
- **`outcome_reports`**: `report_id`, `delivery_id`, `event`, `stage` (`'funnel'` 2,289 / `'outcome'` 2,282), `count` (`INTEGER`, nullable), `reported_on`, `settles_on` (`TEXT`, nullable), `measurement_definition` (`TEXT`, nullable).
  - DB constraint: `settles_on IS NULL OR (count IS NULL AND settles_on >= reported_on)`.
- **`secondary_reports`**: `report_id`, `delivery_id`, `metric`, `numerator` (`INTEGER`, nullable), `denominator` (`INTEGER`), `window_days`, `reported_on`, `settles_on`.
  - DB constraints: `numerator BETWEEN 0 AND denominator`; `denominator >= 0`; `numerator IS NULL OR denominator IS NOT NULL`; `settles_on IS NULL OR (numerator IS NULL AND settles_on >= reported_on)`.
- **`ad_limits`**: `limit_id`, `scope_id`, `ad_id`, `max_spend_usd`, `remaining_capacity`, `effective_on`, `reported_on`, `reason`.
  - 21 rows have `max_spend_usd = 0`; 18 rows have `remaining_capacity` populated (17 of which are `0`).
- **`ab_tests`**: `comparison_id` (98 distinct comparisons), `arm_id` (all 98 have exactly 2 arms: `arm_01`, `arm_02`), `delivery_id`, `assignment_method`, `changed_element`, `held_fixed`, `reported_on`.
  - 0 peer `ab_tests` rows; 0 comparisons cross `case_id`s; 4 comparisons span >1 `scope_id` within the same case.
- **`video_segment_metrics`**: `segment_report_id`, `delivery_id` (270 distinct deliveries), `segment_start_ms`, `segment_end_ms`, `playbacks_at_start`, `playbacks_at_end`, `cta_clicks`, `reported_on`.

---

## 3. Join Graph

```text
marketing_requests.csv (case_id, campaign_id, as_of, ...)
  ├── campaign_id ──▶ dataset/campaign_briefs/*.md (30 briefs)
  └── case_id     ──▶ case_scopes (scope_id, eligible, max_spend_usd)
                        ├── [scope_id] ──▶ delivery_report (delivery_id, ad_id, spend_usd, ...)
                        │                    ├── [ad_id]       ──▶ ads (ad_copy, cta, media_path, ad_source, brand)
                        │                    ├── [delivery_id] ──▶ outcome_reports (stage, event, count, reported_on, settles_on, measurement_definition)
                        │                    ├── [delivery_id] ──▶ secondary_reports (metric, numerator, denominator, window_days, reported_on, settles_on)
                        │                    ├── [delivery_id] ──▶ ab_tests (comparison_id, arm_id, changed_element, held_fixed, reported_on)
                        │                    └── [delivery_id] ──▶ video_segment_metrics (segment_start_ms, segment_end_ms, cta_clicks, reported_on)
                        └── [scope_id, ad_id] ──▶ ad_limits (max_spend_usd, remaining_capacity, effective_on, reported_on, reason)

Peer benchmark path (no case_id):
  case_scopes (case_id IS NULL) ──▶ delivery_report ──▶ ads (ad_source = 'peer', campaign_id)
                                                     ├──▶ outcome_reports (90 rows)
                                                     └──▶ secondary_reports (28 rows)
```

---

## 4. Data Quality Traps & Edge Cases Discovered

1. **Future reports after `as_of` cutoff (must filter out!):**
   - `outcome_reports`: **54** rows have `reported_on > case.as_of`.
   - `secondary_reports`: **71** rows have `reported_on > case.as_of`.
   - `ad_limits`: **116** rows have `reported_on > case.as_of` (and `effective_on > as_of`).
   - `delivery_report`, `ab_tests`, `video_segment_metrics`: 0 rows after `as_of` for client scopes, though filtering by `reported_on <= as_of` everywhere is still mandatory.
2. **Published but future-effective `ad_limits` (`effective_on > as_of`):**
   - **68** rows in `ad_limits` have `reported_on <= as_of` AND `effective_on > as_of` (scheduled limit changes not yet active on `as_of`).
3. **Multiple snapshots per `(delivery_id, event)` or `(delivery_id, metric)` or `(scope_id, ad_id)`:**
   - `outcome_reports`: **167** `(delivery_id, event)` pairs have >1 snapshot (e.g., an early unverified/provisional count later replaced by a signed reconciliation, or a pending `count = NULL` row later settled).
   - `secondary_reports`: **76** `(delivery_id, metric)` pairs have >1 snapshot (e.g., pending `numerator = NULL` later settled).
   - `ad_limits`: **194** `(scope_id, ad_id)` pairs have >1 limit row (provisional vs signed vs revised clearances).
4. **Pending vs zero counts:**
   - `outcome_reports`: **62** rows have `count IS NULL` and `settles_on` populated (must map to JSON `null` / `pending`, never `0`).
   - `secondary_reports`: **77** rows have `numerator IS NULL` and `settles_on` populated (note: `denominator` is never NULL and never 0 in `secondary_reports`, though code must still guard against division by zero).
5. **Differing `measurement_definition` values:**
   - **522** `outcome_reports` rows (166 distinct strings) carry a `measurement_definition` describing caveats such as provisional duplicates, partial-day exports, exclusions, or reconciled counts.
6. **Multi-delivery `(scope_id, ad_id)` pairs & multi-delivery A/B arms:**
   - **10** `(scope_id, ad_id)` pairs have >1 `delivery_id` in `delivery_report` (must aggregate properly or inspect per delivery).
   - **14** A/B test arms in `ab_tests` span multiple `delivery_id`s.
7. **Multi-file carousel `media_path` in `ads`:**
   - **6** ads store **newline-separated (`\n`)** file paths in `ads.media_path` (carousel images). Splitting by `\n` resolves all 88 disk files with 0 missing files and 0 unreferenced files.
8. **Test cost / slot / capacity rules embedded in text:**
   - Some `ad_limits.reason` values (e.g., `ad-limit_10`) contain structured rules for future test slots, media floors, setup fees, recipient capacity/day, and delivery+review lag math. Request `question` fields can also contain ad-specific contribution overrides (e.g., `case_36` specifies signed contribution per unit for `ad_09` and `ad_11`).
9. **Reversed `secondary_operator` (`>=` vs `<=`):**
   - While most requests cap failure/return rates with `<=`, **10** scored requests (and 4 sample requests) require a minimum quality share using `>=`.
10. **Non-contiguous `case_id` numbering:**
    - `marketing_requests.csv` starts at `case_36` and ends at `case_643` with gaps (500 rows total), because `case_01`..`case_35` plus `case_636`..`case_637` are in `sample_marketing_requests.csv`. Never assume contiguous indices.
