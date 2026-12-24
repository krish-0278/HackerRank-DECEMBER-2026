# Reverse-Engineered Decision Rules (`sample_marketing_requests.csv` vs `sample_output.csv`)

Analyzed all **37** sample requests (`case_01`–`case_35`, `case_636`, `case_637`) against `sample_output.csv`, and cross-checked edge patterns present in `marketing_requests.csv` (500 scored requests).

---

## 1. Confirmed Rules (Verified 37/37 on `sample_output.csv`)

### A. Cutoff Filtering (`as_of`) & Snapshot Selection — **CONFIRMED**
1. **Strict `as_of` cutoff:** Only use `outcome_reports`, `secondary_reports`, `ad_limits`, `ab_tests`, and `video_segment_metrics` where `reported_on <= request.as_of`.
   - *Example (`case_01`, `as_of = 2026-06-05`):* For `delivery_04` (`ad_12`, Seattle `scope_29`), `secondary-report_04` (`reported_on = 2026-06-05`, `numerator = null`, `settles_on = 2026-06-08`) is visible, while `secondary-report_05` (`reported_on = 2026-06-08`, `numerator = 0`) is after `as_of` and ignored. Thus `ad_12` is `pending` and cannot be funded.
2. **Latest snapshot by `reported_on <= as_of`:** When multiple reports exist on or before `as_of` for the same `(delivery_id, event)` or `(delivery_id, metric)`, take the latest `reported_on <= as_of`.
3. **Effective date for `ad_limits`:** An `ad_limits` row applies only if `reported_on <= as_of` **and** `effective_on <= as_of`. (In samples, all 10 `ad_limits` rows have `reported_on = effective_on <= as_of`; 68 rows in scored cases have `reported_on <= as_of < effective_on`.)

### B. Eligibility & Secondary Limit Filtering — **CONFIRMED**
1. **Scope eligibility:** Only scopes with `case_id = request.case_id` AND `eligible = 1` are bookable.
   - *Example (`case_02`, `case_15`):* Higher-volume deliveries in `eligible = 0` scopes (`scope_64` with 30 requests in `case_02`; `scope_39` with 30 opens in `case_15`) are excluded from both `decision_metrics_json` and `allocations_json`.
2. **Qualifying outcomes only:** Only `outcome_reports` with `stage = 'outcome'` and `event = request.success_event` count. Funnel events (`attributed_new_install`, `outbound_click`, `guide_form_submitted`, etc.) and `video_segment_metrics` CTA clicks never qualify as primary outcomes.
   - *Example (`case_22`):* `ad_98` led on installs but had only 10 fulfilled orders on `$54`, so `ad_99` won in Texas.
3. **Pending or zero primary outcomes cannot be funded:** If `latestOutcome` is missing, `count === null` (`pending`), or `count <= 0`, the candidate cannot be allocated.
4. **Secondary metric gate:** Compute `secPct = (numerator / denominator) * 100`.
   - If `latestSecondary` is missing, `numerator === null` (`pending`), or `denominator === 0` (`unavailable`), then `meets_limit = null` and the candidate **cannot be funded** (`case_01`, `case_04`, `case_13`, `case_19`, `case_24`).
   - Check `secPct <= secondary_limit_pct` when `secondary_operator === '<='` (33 samples) and `secPct >= secondary_limit_pct` when `secondary_operator === '>='` (4 samples: `case_11`, `case_14`, `case_25`, `case_29`).
   - Exact boundary passes (`case_25`: `47/50 = 94% >= 94%` passes!).
5. **Hard spend/capacity stops:** Exclude any `(scope_id, ad_id)` where `scope.max_spend_usd === 0` (`case_03`, `case_15`, `case_19`, `case_23`, `case_25`, `case_29`, `case_34`), `ad_limit.max_spend_usd === 0` (`case_17`: `ad-limit_02..04`; `case_35`: `ad-limit_07`), or `ad_limit.remaining_capacity === 0`.

### C. Ranking & Budget Allocation Math — **CONFIRMED (37/37 exact match)**
1. **Scoring metric per `(ad_id, scope_id)` candidate:**
   - `cost_per_outcome`: lower `spend_usd / outcomes` is better (equivalently, higher `outcomes / spend_usd`).
   - `net_value`: higher `(outcomes * outcome_value_usd - spend_usd) / spend_usd` (net contribution per dollar of ad spend!) is better.
     - *Confirmed in `case_12` (`scope_101` vs `scope_46`):* `scope_46` had higher total historical net value (`$343` vs `$329`), but `scope_101` had higher net value per dollar (`$329 / $61 = $5.39/$` vs `$343 / $73 = $4.70/$`), so `scope_101` was funded first to its `$75` cap, and `scope_46` got the remaining `$50`.
     - *Confirmed in `case_27`:* `scope_26` (`ad_124`: `$620 / $52 = $11.92/$`) and `scope_07` (`ad_123`: `$536 / $52 = $10.31/$`).
   - `max_confirmed_outcomes`: higher `outcomes` (in `case_03`, all deliveries in the same scope had equal spend `$64`).
2. **Greedy allocation across ranked `(ad_id, scope_id)` pairs:**
   - Sort all passing candidates globally by descending score.
   - Iterate in rank order: allocate `amt = min(remaining_budget, remaining_scope_cap, ad_limit_cap)`.
   - Deduct `amt` from both `remaining_budget` and `remaining_scope_cap`.
   - **Multi-ad allocation inside one scope:** Only occurs when the top-ranked ad in that scope hits a lower `ad_limits.max_spend_usd` leaving remaining `scope.max_spend_usd`! Then the next-ranked passing ad in that scope can take the leftover scope cap (`case_16`: `ad_69` capped at `$30` inside `scope_93` cap `$75`, then `ad_70` takes `$45`; `case_26`: `ad_120` capped at `$25` inside `scope_70` cap `$105`, then `ad_117` takes `$50`).
   - Tested against all **37** rows in `sample_output.csv`: **37/37 exact match** on `allocations_json` and `unallocated_budget_usd`.
3. **Budget reconciliation:**
   - `sum(allocation_usd) + unallocated_budget_usd === request.budget_usd` (**37/37** exact match).
   - Proposed A/B test costs are **never** subtracted from `unallocated_budget_usd` (`case_01`, `case_636`, `case_637`).
4. **Unallocated budget:** Money is left unallocated whenever total eligible, limit-passing cap across scopes is less than `request.budget_usd` (e.g., `case_01`: `$15`, `case_03`: `$112`, `case_13`: `$200` all unallocated because no ad passed `secondary_limit_pct`), or `budget_usd = 0` (`case_34`).

### D. JSON Output Shapes — **CONFIRMED**
1. **`allocations_json`:** Array of `{"ad_variant_id": string, "scope": {"scope_id": string}, "allocation_usd": number}`. `[]` if nothing funded.
2. **`decision_metrics_json`:**
   - **Coverage rule (37/37 exact match):** Contains **all** `(ad_variant_id, scope_id)` deliveries belonging to `eligible = 1` scopes for that `case_id` (and **0** from `eligible = 0` scopes).
   - **Fields:** `ad_variant_id`, `scope: {scope_id}`, optional `spend_usd`, `qualifying_outcomes`, `primary: {name, value, unit, status}`, `secondary: {name, value, unit, status, operator, limit, meets_limit, optional numerator, optional denominator}`.
   - **Rounding:** Numeric `value`s are rounded to at most 2 decimal places (`spend / outcomes` and `(numerator / denominator) * 100`), matching all 37 sample rows within `0.01`.
   - **Pending values:** `value: null`, `status: "pending"`, `meets_limit: null` (never `0` for pending!).
3. **`creative_recommendations_json`:**
   - Present when the question asks for a creative edit, copy test, video opening edit, or new creative idea (`case_01`, `case_30`, `case_32`, `case_33`, `case_34`, `case_636`, `case_637`); `[]` otherwise.
   - Keys: `ad_variant_id` (or `null` for new creative), `element`, `proposed_change`, plus optional `reference`, `reason`, `source_id`.
4. **`comparisons_json`:**
   - `status: "analyzed"`: includes `comparison_id`, `arms`, `varied`, `held_fixed`, `finding` (`case_01`, `case_32`).
   - `status: "proposed"`: includes `comparison_id: null`, `arms`, `varied`, `held_fixed`, `decision_rule`; when test prices are given in the request/limits, also includes `estimated_cost_usd`, `available_for_test_usd`, `fits_budget` (`case_636`, `case_637`).
5. **`evidence_refs_json`:** Array of `{"source_id": string, "detail": string}` citing `case_id`, `scope_id`, `delivery_id`, `outcome-report_*`, `secondary-report_*`, `ad-limit_*`, `ab-test_*`, `video-segment_*`, and `ad_*` used.

---

## 2. Inferred / Scored-Only Rules (Observed in `marketing_requests.csv`, Not Present in 37 Samples)

These patterns appear in the 500 scored requests and must be handled cleanly in our design:

1. **Per-ad unit value & effective date in `question` (`net_value` with blank `outcome_value_usd`):**
   - *Observed in 16 scored cases* (e.g., `case_36`, `case_44`, `case_59`): `outcome_value_usd` is blank in CSV, and the `question` gives per-ad signed contribution terms (sometimes with an `effective on <date>` that must be checked against `as_of`!).
2. **`incentive_cost_usd` & full-budget reservation / whole-unit projection (`case_59` + 9 others):**
   - *Observed in 10 scored cases:* `incentive_cost_usd` is populated (`0.55` to `3.00`), and `question` specifies: (a) reservations are full-budget alternatives (`<= 1` selected, leave unallocated if net value <= 0), and (b) project whole qualifying outcomes via `floor(reservation_price * (historical_outcomes / historical_spend))`, then compute `projected_outcomes * (contribution_per_order - incentive_cost_usd) - reservation_price`.
   - **Rule status:** **GUESSED / TO VERIFY IN CODE** via request-parsing + deterministic math (no sample uses `incentive_cost_usd`).
3. **Test cost, slot date, daily capacity, and reporting lag inside `ad_limits.reason` (`ad-limit_10`, etc.):**
   - *Observed in scored cases:* `ad_limits.reason` can hold test pricing (`media floor`, `setup fee`), slot dates, daily capacity, and delivery/review day lags, requiring `fits_deadline` in `comparisons_json` (per `dataset/output_json.md`).
   - **Rule status:** **CONFIRMED in `output_json.md`**, exact cases to be cataloged in Step 3/4.
4. **Multi-delivery `(scope_id, ad_id)` pairs (10 pairs in scored cases) & multi-delivery A/B arms (14 arms):**
   - *Rule status:** **GUESSED:** When the same `(scope_id, ad_id)` has multiple `delivery_id`s in `delivery_report` (with valid settled reports `<= as_of`), pool spend, qualifying outcomes, and secondary numerators/denominators across those deliveries (unless `measurement_definition` indicates one is invalid/provisional!). Need to verify those 10 pairs and `measurement_definition` strings in Step 4/5.
5. **Provisional / superseded `outcome_reports` snapshots & `measurement_definition` caveats:**
   - *Observed in scored cases (e.g., `case_54`, `case_59`, `case_161`):* Earlier snapshots can be unverified/provisional duplicates, and a signed reconciliation snapshot may arrive *before* `as_of` (use it!) or *after* `as_of` (must ignore it!). Also need to check if any `measurement_definition` flags a single snapshot as unusable even when no newer snapshot exists by `as_of`.
6. **Note on `max_confirmed_outcomes` across different spends:**
   - In `case_03` (the only `max_confirmed_outcomes` sample), all deliveries in `scope_76` spent `$64`. In the 30 scored `max_confirmed_outcomes` cases, if spends differ across scopes/ads, we should check whether ranking is by `outcomes` or `outcomes / spend_usd` (likely `outcomes / spend_usd` for maximizing total outcomes from a fixed budget, or check if spends in those 30 cases are equal or unequal).
