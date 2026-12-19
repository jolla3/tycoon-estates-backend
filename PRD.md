# Tycoon V2 Product Requirements (2026-12-17) — authoritative programme direction

**Status:** Approved product and engineering direction; Batches 0–3 are implemented in the uncommitted backend workspace on top of baseline `a05b898` (not committed, deployed or migrated). This section is the current programme-level authority and supersedes earlier G4/G5 scope framing where it extends the product. Earlier sections in this file describe the G4 bank-integration programme historically; their locked G4/G5 invariants (connection-scoped credentials, provider gating, G3 financial authority, G5 protected SMS/posting gates) remain in force and are preserved by V2.

**Implementation status (2026-12-19):** Batch 0 security/reliability gates; Batch 1 tenant workspace contracts, explicit `BillingStatement` revisions, immutable `ChargeAdjustment`, FIXED/MANUAL utility methods, unified Money In (existing canonical payment endpoints) and SMS workflow settings/preferences; Batch 2 `UtilityReading`, `UtilityRate`, exact BigInt half-up utility calculation, metered preview/finalize, charge snapshots and consumption reports; Batch 3 capability-gated `/reports/mpesa` and `/reports/banking`, utility/platform operations endpoints, platform missing-subscription repair, and additive Reports V2 aggregates are implemented server-side. The reporting service now also backs the redesigned executive dashboard and Reports V2 with deterministic insights, backend-computed previous-period comparisons, six-period trend, operations/portfolio breakdowns, tenancy movements, recent activity, enriched `/reports/sms` and `/reports/payments` query endpoints, and estate-scoped aggregation via `clientContext` (`req.query.estateId`). Workspace read contracts are implemented additively (`GET /estates/:id/workspace`, extended `GET /houses/:id` and `GET /tenants/:id`) and the canonical Money In list read model (`GET /payments`) now returns scoped summaries, breakdowns and exception/reconciliation filters. V2 index readiness failures return actionable HTTP 503 `V2_BILLING_INDEXES_UNAVAILABLE` diagnostics, with a read-only preflight script (`scripts/diagnostics/v2IndexPreflight.js`). The V2 migration in `scripts/migrations/20261218_v2_billing_indexes.js` is dry-run by default and has **not** been executed; fail-closed V2 writers reject until it is applied in a safe environment. Unresolved business decisions below remain isolated defaults pending owner sign-off. Frontend implementation/verification is tracked in the frontend repository docs.

**Baselines:** backend `a05b898`, frontend `ebf912e`. Backend owns authentication/authorization, product entitlements, estate scoping, financial calculations and records (`RentCharge`, `Payment`, `PaymentAllocation`, `Ledger`, `TenantCreditMovement`, deposits), adjustments/statements, provider integrations and notification lifecycle. Frontend owns presentation/navigation/typed API consumption only (see frontend docs).

**Existing functionality retained (do not replace):** cookie sessions, `clientContext` estate filtering, `authorize()`, `requireProduct()`/`checkEntitlement()` (`Client.isActive && Subscription.products`), integer-cent financial engine, tenant-credit/cross-tenancy allocation/settlement, deposits, manual payments, fixed `HouseBillingConfig`/`HouseTypePlanVersion` billing, due-day monthly cycles with no proration, M-PESA C2B/Pull/G5 submission/posting/G5 protected SMS, G4 bank connections/accounts/sync, queue/retry/idempotent SMS, platform admin and audit.

### 1. Vision, roles and permissions

Rent and utilities become one billable tenant account; every charge traces to its source (fixed line, approved reading+rate, or manual assessment) and immutable statement revision; money in traces from provider evidence to posted `Payment`/allocations; backend aggregates feed Reports V2. Roles unchanged: `CLIENT_OWNER`/`CLIENT_ADMIN` manage client operations including readings approval/manual charges/adjustments/notification settings; `STAFF` estate-scoped read plus permitted individual SMS send/preview (not house/tenant/banking/staff management, manual payments, or financial corrections); `SUPER_ADMIN` platform console only, not a bypass of client `requireProduct`; tenants only public tokenised payment evidence submission. Frontend visibility is usability; backend authorization/estate scope/product gates are enforcement. No new permission or entitlement system.

### 2. Utility billing methods

- **FIXED:** existing config/plan lines, default for all existing rows; generation/identity unchanged.
- **METERED:** approved `UtilityReading` for a house/utility/tenancy/period × effective `UtilityRate`; creates `RentCharge` with reading/rate/rounding snapshots.
- **MANUAL:** owner/admin entered assessed amount with reason/note and author snapshot; creates `RentCharge` with method `MANUAL`.
- One primary utility charge per tenancy/period/chargeType/description per existing `RentCharge` unique identity (`uniq_tenancy_period_charge_desc`); changing method for an issued period requires a `ChargeAdjustment`.

### 3. Reading model and calculation (no physical meter registry)

**No `HouseUtilityMeter` entity.** Readings are scoped directly to `{clientId, estateId, houseId, utilityType, tenancyId, period, kind}` with kinds `REGULAR|CLOSING|OPENING|RESET|CORRECTION`, statuses `RECORDED|APPROVED|REJECTED|SUPERSEDED`, integer thousandths of a unit (`previousReadingMilli`, `currentReadingMilli`, `consumptionMilli`), reading time, optional `meterReference` free-text note, baseline reason (`INITIAL|METER_REPLACED|MOVE_IN|CORRECTION`), supersede link and audit fields. Baselines/resets handle first readings and meter replacement without meter inventory. Approved readings are immutable; corrections supersede.

**Exact calculation:** reading scale 1000; rate stored as integer milli-cents per unit (scale 1000, i.e. 1/1000 cent; KSh 50.00/unit = `5_000_000`; up to 5 KSh decimals); `chargeCents = roundHalfUp((consumptionThousandths × rateMilliCents) / 1_000_000)` using `BigInt` throughout, half-up rounding per utility line, overflow rejected (safe-integer/cap checks; no clamp/wrap), zero-cent result creates no charge line. Parsers enforce ≤3 reading decimals and ≤5 rate decimals; negative consumption rejected. Snapshots of previous/current/consumption milli, `rateId`, `rateMilliCentsPerUnit`, rounding and method stored on `RentCharge`; `amountDueCents` immutable after insert.

**Rates:** append-only `UtilityRate` per estate+utility with `rateMilliCentsPerUnit`, `effectiveFromPeriod (YYYY-MM)`, version/author/note; resolution picks latest effective period ≤ billing period. Estate scope is the default; house-specific rates remain an unresolved business decision.

**Cycle and handover semantics (verified existing):** period `YYYY-MM` Nairobi; due-date window is full Nairobi calendar day of configured due day clamped to month end; eligibility is tenancy overlap with that window (`ACTIVE`/`CLOSED`); late joiner after due-day window moves to next period with no proration; `ensureChargesForHouse` rejects ambiguous multiple overlapping tenancies but `generateChargesForEstate` currently lacks this guard. V2 enforces one billable tenancy per house+period; outgoing `CLOSING` reading and incoming `OPENING` baseline (equal to closing/reset value) split consumption intervals without overlap; same-day due-date handover default = outgoing owns period (business decision item).

### 4. Charge adjustments (proven against existing engine)

Existing engine facts: `ensureChargeAndLedger` rejects `amountDueCents <= 0`; `RentCharge` has no VOID/CANCELLED status; projections assume `balance = amountDueCents - paid`; allocation/obligations only consider `balanceCents > 0`; `MANUAL_ADJUSTMENT`/`REVERSAL` ledger enums exist but no code posts them; `Payment.status REVERSED` unused; `TenantCreditMovement.ADJUSTMENT` reserved/unused. **No negative `RentCharge` rows are allowed.**

V2 adds immutable `ChargeAdjustment`: `clientId, estateId, houseId, tenantId, tenancyId, targetChargeId, period, direction ('DEBIT'|'CREDIT'), amountCents (>0 safe int), reasonCode, note, idempotencyKey, status ('POSTED'|'REVERSED'), createdBy/approvedBy/postedAt, ledgerEntryId, statementId/statementRevision`. DEBIT increases net due (ledger `MANUAL_ADJUSTMENT` negative, `RentCharge.adjustmentCents += amount`, balance/status updated, existing allocation picks it up). CREDIT reduces net due up to current balance (ledger positive for applied portion, `adjustmentCents -= applied`); excess becomes `TenantCreditMovement` `ADJUSTMENT` credit applied via existing `settleTenantAccount`/allocation; adjustments never create `Payment`/`PaymentAllocation` rows or inflate cash collected. Projection updates in `tenantCredit.service.js` and `accountingPosting.service.js` (and verifier/read models) use `netDue = amountDueCents + adjustmentCents`; `amountDueCents` and snapshots never rewritten. Transactional with idempotency key, tenancy lock/rev bump, ledger source-reference idempotency, extended `postEntry` guards for `MANUAL_ADJUSTMENT`, audit in same session. No `RentCharge` index migration needed.

### 5. Statements (immutable revisions)

Explicit `BillingStatement` record (thin document header, not a financial authority): unique `{clientId, tenancyId, period, revision}`, `statementKey`, `previousStatementId`, `issuedAt/By`, `reason`, `dueDate`, immutable `lineItems[]` snapshots (charge/adjustment links, method, readings/rates, calculation text), `totals` snapshots, `chargeIds[]`, `adjustmentIds[]`. Current statement = highest revision. Live paid/balance/status computed from charges/allocations and returned alongside. Initial issuance revision 1 for committed charge set; corrections/additions create `N+1` referencing previous; prior revisions immutable. Historical periods without statements remain readable via existing charge endpoints; no fabricated history. `ChargeAdjustment` links to resulting statement/revision.

### 6. SMS and notifications

Preserve queue/idempotency/retry/history/broadcast/templates/preview/G5 protected lease. V2 decouples billing SMS from unconditional post-generation queueing: `Estate.billingSmsMode` (`MANUAL` default or `AUTO`), optional tenant opt-out (business decision), owner/admin notification settings API; statement-based template `billing_notification:v3`; preview returns exact rendered text, estimated segments (GSM-7 160/153 vs UCS-2 70/67), statement/revision identity; cost shown only if provider supplies reliable cost. `SmsMessage` gains `statementId`, `statementRevision`, `templateVersion`; deterministic idempotency key includes statement id/revision/template version; corrections/resends explicit with duplicate warning; stale `processing` recovery added to standard dispatch using `processingStartedAt`; delivery metrics from stored statuses; SMS failure never affects billing commit.

### 7. Capability-based Banking/M-Pesa access and reporting

Existing entitlement authority unchanged (`checkEntitlement`, HTTP `requireProduct`, worker checks). V2 adds: capability-scoped report endpoints `/reports/mpesa` and `/reports/banking` guarded by `requireProduct` and existing report routes stay backward compatible; `/reports/utilities` for consumption; shared capability data available from existing `/subscription` (optional additive `/auth/me` products); platform missing-subscription repair path. Reports V2 authoritative sources: charges net due/adjustments/allocations; approved readings (m³ and kWh separate); tenancy/house occupancy; payments/allocations/receipt model; gated M-PESA provider data; bank transactions/connections; SMS statuses; statements as document counts. Combined views use canonical `Payment` totals only; provider totals not double-counted.

#### 7.1 Executive dashboard and Reports V2 reporting contract (implemented)

**Scope and period.** Every report read is scoped by `clientContext` (client plus estate filter derived from `req.query.estateId`; restricted users receive `$in` over assigned estates) and a Nairobi calendar month `period=YYYY-MM` (default current). The period-month semantics are identical across dashboard, management, utilities, payments, SMS, M-PESA and banking reports. Missing or failed sections are returned/rendered as not available, never coerced to zero. `/reports/dashboard` and `/reports/management` are additive/backward compatible with earlier dashboard summaries.

**Endpoint inventory (all authenticated, client/estate scoped):**
- `GET /reports/dashboard?period=` — enriched executive dashboard payload: `period`, `generatedAt`, `scope` (`CLIENT_WIDE|ESTATE|ESTATE_RESTRICTED`, `estateId`, `estateCount`), `previousPeriod`, `comparisons`, `trend` (six periods ending at selected period), `rent` (billed/collected/open-period balance/adjustments/collectionRatePercent/totalOpenBalanceCents/overdueOpenBalanceCents/openChargeCount/overdueChargeCount), `portfolio` and `houses` (active houses, occupancy, tenants, house types, unclassified), `status` (paid/partial/unpaid), `operations` (pending utility readings, utility billed/balance, water m³ and electricity kWh consumption separately, tenancy moves, unclassified houses), `tenancyMovements`, `recentActivity` (confirmed payments + move-ins/move-outs), `recentPayments` (enriched with estate/house/tenant names), `byEstate`, `byHouseType`, `bank`, `sms` (period-scoped full SMS report fields), `statementSummary`, `alerts`, `insights`, `tenantsWithOutstandingCount`.
- `GET /reports/management?period=` — dashboard payload plus `arrears`, `billedVsPaid` (by charge type, adjustments, previous arrears, total outstanding including arrears), `utilities` and entitled `mpesa`/`banking` sections (`sections` only composed when entitled; unavailable external sections represented explicitly).
- `GET /reports/utilities?period=` — separate WATER/ELECTRICITY consumption and money slices, totals, byEstate, house-level rows, pending readings, effective-dated rates. Water m³ and electricity kWh are never summed.
- `GET /reports/payments?period=&limit=` — confirmed `Payment` rows for the selected Nairobi month, estate-scoped, enriched with estate/house/tenant names; limit capped at 500 (default 50). This is cash-receipt timing and is distinct from “Collected” (measured against charges belonging to the month).
- `GET /reports/sms?period=` — `SmsMessage` lifecycle report for messages created in the period: total, sent, failed, pending (queued + processing only), unknown, cancelled, attempted (sent+failed+unknown), deliveryRatePercent = sent ÷ attempted (null when nothing attempted), segments, statementLinked, protectedCount, byStatus/byType/byTemplateVersion, and up to 100 enriched records.
- `GET /reports/mpesa?period=` (requires MPESA) — reconciled receipt state buckets, verification breakdown and posted summary; `GET /reports/banking?period=` (requires BANKING) — persisted bank transaction totals, match/processing/event breakdowns, estate totals, accounts and connections.

**Backend comparisons (never recalculated in the frontend).** `comparisons` compares the selected month with the immediately preceding month in the same client and estate scope. Amount comparisons (`billedCents`, `collectedCents`, `openPeriodBalanceCents`, `totalArrearsCents`) return `available`, current/previous values, delta cents, delta percent, direction and higher-is-better; rate comparisons (`collectionRate`, `occupancyRate`) return percentage-point deltas. When the previous period has no charges (`previousRow.chargeCount === 0`), amount comparisons are explicitly unavailable with reason `"No charges were recorded for the previous period, so an amount comparison is not defined."` Rate comparisons are unavailable when either period has no billed charges with an explicit reason. Total arrears and occupancy comparisons are explicitly unavailable because no historical portfolio snapshots exist (“No historical portfolio arrears snapshots are stored.” / “No historical occupancy snapshots are stored; occupancy reflects current House records.”).

**Deterministic operational insights.** `insights` is computed server-side from live records for the scope and month; an empty array means all rules evaluated to zero, while a missing field means insight data was not available (not “all clear”). Each item contains `{ id, title, description, count, countLabel, secondaryCount, secondaryCountLabel, amountCents, reason, severity, href, actionLabel, source, requiresProduct }`; items are sorted by severity (critical, warning, info), then amount, count, and id. Rules: `arrears` (RentCharge UNPAID/PARTIAL positive balance; critical when any overdue; `/reports#arrears`), `pending_readings` (UtilityReading status RECORDED for period; `/reports#utilities`), `unmatched_bank` (BankTransaction matchStatus UNMATCHED across all dates; requires `BANKING`; `/transactions/unmatched`), `failed_sms` (SmsMessage failed created in selected Nairobi month; `/sms`), `vacant_houses` (active House status vacant; `/houses`), `unclassified_houses` (active House without houseTypeId; `/houses`). Every insight states its count/amount, reason and source collection.

**Metric ownership and missing-data rules.** Backend owns all metric definitions and aggregations from named collections: `RentCharge`/`ChargeAdjustment` (billed, collected, open balances, collection rate, arrears, charge status, trend), `UtilityReading`/`UtilityRate` (consumption, pending readings, rates), `House`/`Tenancy`/`HouseType` (occupancy, house types, movements), `Payment` (payments in period), `SmsMessage` (SMS lifecycle/delivery rate), `MpesaTransaction` (entitled M-PESA), `BankTransaction`/`BankAccount`/`BankConnection` (entitled banking), `BillingStatement` (document counts only). Missing/unknown figures stay `null`/unavailable and are never fabricated as zero.

### 7.2 Workspace contracts, Money In read model and V2 index diagnostics (implemented)

- **Estate workspace (`GET /estates/:id/workspace`):** authoritative estate-scoped payload combining identity/config, period occupancy and collections metrics, active/occupied/vacant/inactive/unclassified inventory with house/tenant linkage, active tenants, tenancy movements, `byHouseType` breakdown, strict WATER/ELECTRICITY utility split (`utilities.byType`, separate `utilities.other`/`ratesByType`, `chargeBreakdown`), utility rates/recent readings, recent confirmed receipts, activity (audit events plus persisted estate-scoped tenancy moves, statements, adjustments, allocations and approvals, with sensitive metadata filtered) and deterministic insights (computed in the estate service from live records; missing data stays unavailable). `GET /houses` supports opt-in `isActive=true|false` and `status=inactive` and never silently hides inactive houses when omitted. All reads enforce `clientId` + estate scope; no client recalculation.
- **House detail (`GET /houses/:id`):** extended additively with occupancy state, estate/type/rent attributes, totals (billed/paid/outstanding/overdue/current-period outstanding), billing configs grouped by `FIXED|METERED|MANUAL`, tenancy history/current/previous, charges with attribution (`CURRENT_TENANCY|PREVIOUS_TENANCY|UNATTRIBUTED_LEGACY`) and reading/rate snapshots, monthly history, readings/outstanding-reading work, confirmed receipts, utility summary and activity. Existing ledger-known arrears remain separately available via the house billing account endpoint.
- **Tenant detail (`GET /tenants/:id`):** extended additively with current/previous tenancies, statements, immutable adjustments, utility readings/charges/summary, SMSPreference details and payment history with allocation/credit breakdowns while preserving existing financial/account/payment/billing/SMS payloads. Gross receipts, applied rent, existing credit, outstanding charges and verified known arrears remain distinct concepts; unknown values stay null/not available.
- **Money In read model (`GET /payments`):** canonical `Payment` receipt list gains estate/tenant/house-scoped `search` (receipt reference, provider transaction id, house number, tenant name, period), `sort` (`NEWEST|OLDEST|AMOUNT_DESC|AMOUNT_ASC`), `allocation` (`ALL|ALLOCATED|PARTIAL|UNALLOCATED|UNKNOWN`), `reconciliation` (`ALL|VERIFIED|EXCEPTIONS`), `tenderMethod` and `period` (`YYYY-MM`, used for charges billed/paid/outstanding) alongside `startDate`/`endDate` receipt filters; response adds `summary` (receipt count, cash received, receipt applied to rent, existing credit applied, new tenant credit, allocation completeness, exception count, period charges billed/paid/outstanding/open counts/overdue), `breakdowns` (by source, status, tender method, allocation, exceptions counts) and `appliedFilters`. Receipts are never double-counted with provider transaction evidence; credit applications are detail-only, never money received; reversed/void rows excluded. Requires read-model and canonical M-PESA query indexes to be aligned (fails closed otherwise).
- **V2 index diagnostics:** `assertV2IndexesAligned()` remains the fail-closed guard before V2 writers; the centralized error handler maps its `V2_BILLING_INDEXES_MISALIGNED` error to HTTP 503 JSON `V2_BILLING_INDEXES_UNAVAILABLE` with safe `details` (missing/misaligned indexes) and remediation instructions. `scripts/diagnostics/v2IndexPreflight.js` performs read-only index inspection and never creates/drops indexes or executes migrations. Operators must apply the guarded migration in an approved environment; the workspace has not executed it.

### 8. Security and reliability requirements (Batch 0 release gates)

Mandatory before production exposure/new utility rollout: Daraja callback authentication (port verifier seam from documented branch or keep callbacks closed); strict CSRF double-submit (require header match even on allow-listed Origin); session regeneration on login; account-scoped auth throttling with bounded state and non-fail-open auth path; `/ready` includes financial index readiness and session-store health; `/api-docs` gated in production; production configuration validation (fail startup if `FRONTEND_URL`/required values unset; no localhost default in production); `start` script runs Node production server; preserve existing staff `updateStaff` estate ownership validation and enforce bank connection/account estate scope checks; CI and honest test integrity (replica-set integration where required); dependency audit gate; frontend reliability counterparts documented in frontend repo. Preserve G4/G5 invariants and existing safeguards. Longer-term: observability/alerts, backup/restore drills, pagination/splitting large services, performance aggregation.

### 9. Migration and compatibility

Additive fields with defaults (`billingMethod: FIXED` for existing configs/charges); no rewrite of existing amounts/snapshots; no `RentCharge` primary index change. New collections `UtilityReading`, `UtilityRate`, `ChargeAdjustment`, `BillingStatement` require manifest-controlled migrations/preflight/readiness registered in index readiness gates and fail-closed financial writes; no autoIndex reliance; migrations never run against non-test/unsafe DB. New readiness checks added to `/ready`. Statements start with V2 issuance or lazy derived read for history; old SMS rows remain readable; rollback via additive disable, not schema rollback.

### 10. Acceptance criteria and roadmap

Acceptance: fixed billing unchanged; readings/rates exact integer/BigInt with half-up/overflow/parser rules and snapshot preservation; one approved billable reading per tenancy+utility+period; one billable tenancy per house+period handover guard; adjustments immutable/idempotent/no negative RentCharge/no cash inflation/credit excess flows through existing settlement; statements immutable with revision chain and SMS statement/revision linkage; SMS manual-default policy/segments/retry recovery; capability reports enforced on backend; dashboard/Reports V2 return backend-computed comparisons (explicit unavailable reasons when undefined), deterministic insights with counts/reasons/sources, separate water/electricity consumption, period-scoped SMS/payments reports, and preserve missing-vs-zero semantics; Batch 0 security gates closed with CI green and honest tests; audit trail for readings/adjustments/statements/settings; estate isolation preserved.

Roadmap: Batch 0 security/reliability/API/session support; Batch 1 statement/adjustment/fixed+manual utilities/SMS preferences/Money In/report aggregates; Batch 2 metered readings/rates/calc/migrations/readiness/consumption reports; Batch 3 M-Pesa/banking ops/reports/platform improvements. **Unresolved business decisions** (also in frontend PRD V2 §15): utility due date; same-day handover rule/time boundary; rate scope; vacant-house liability; STAFF reading capture; new-house opening baseline/closing waiver; rate correction after issue; tenant SMS opt-out; manual fallback policy for missing readings; export rules; waiver reason/approver; finalisation trigger; sub-cent remainder carry. Isolate undecided behaviour; do not invent accounting rules.

---

# G4 Product Requirements Document: Bank Connections and Co-op Integration

**Status:** Architecture locked for implementation.  
**Repository:** `jolla3/tycoon-estates-backend`  
**Verified GitHub `main` HEAD:** `e0b49c2f122be7ae3ed14eaba9eecfeacee7ce13` (`v2.0.3`)  
**Workspace:** Matches HEAD (`diff` clean for `src/`, `tests/`, `scripts/`, package files).  
**Programme:** After G3 (tenancy-aware accounting); before G5 (Daraja/M-PESA).

> GitHub is authoritative. Fetch and inspect current `main` HEAD before planning or changing code.

## 1. Product definition

Tycoon Estates monitors rent payments for multi-estate clients. G4 enables secure, multi-client bank connectivity so credits on client bank accounts can be discovered (poll or webhook) and attributed through the **existing G3** financial engine.

G4 must ensure:

- Independent API relationships per Tycoon client (and multiple per client when needed).
- No cross-client credential, token, account, or transaction leakage.
- Duplicate provider events cannot create duplicate Payments or Ledger effects.
- Operational failure is visible; success responses must not conceal partial failure.
- Account activation cannot occur when validation fails or is unavailable.

## 2. Scope

### 2.1 In scope

| ID | Capability |
|----|------------|
| G4-S1 | BankConnection model and lifecycle |
| G4-S2 | Connection-scoped credentials in encrypted MongoDB `BankCredential` records, referenced by `BankConnection`, with token isolation |
| G4-S3 | BankAccount link to one connection; physical-account identity preserved |
| G4-S4 | Truthful provider registry: COOP adapter implemented but not operationally ready; KCB/EQUITY/NCBA disabled |
| G4-S5 | Shared normalized ingestion (poll + webhook) |
| G4-S6 | Durable account-scoped sync checkpoints and recovery |
| G4-S7 | Webhook verification using the **verified** Co-op mechanism only |
| G4-S8 | Hand-off to existing G3 reconciliation and accountingPosting |
| G4-S9 | Backend API contract for an external frontend |
| G4-S10 | Monitoring, redaction, production readiness |

### 2.2 Provider boundary

Identifiers **PRESERVE:** `COOP`, `KCB`, `EQUITY`, `NCBA`.  
Only COOP is implemented. Unimplemented providers MUST NOT be connectable or advertised as operational.

### 2.3 Non-goals

- G5 M-PESA / Till / PayBill.
- Second Payment, allocation, RentCharge, or Ledger engine.
- KCB / Equity / NCBA adapters in G4.
- Storing retail internet/mobile banking passwords, PINs, OTPs, or card data as connection secrets.
- Inventing UK Open Banking FAPI/mTLS patterns for Kenya Co-op Connect.
- Frontend implementation in this repository.
- Cross-client account transfer as an ordinary product flow.

## 3. Verified source observations (`e0b49c2`)

- No `BankConnection` model.
- `BankAccount`: unique `{provider, accountNumberHash}`; `connectionStatus` pending/connected/failed; `lastSyncedAt`.
- `BankTransaction`: unique `{provider, providerTransactionId}`; processing states; unused claim fields; `matchedTenancyId`.
- Credentials: process env `COOP_*`; token cache on factory singleton keyed by provider name.
- `connectAccount` may set `connected` after validation errors (non-compliant with locked fail-closed rule).
- `withIdempotency` uses `providerTransactionId` alone; unique index is compound with `provider`.
- Webhook path hardcodes COOP and duplicates persist+reconcile logic.
- G3 path already receives normalized BankTransactions via `reconciliationService`.

Agents MUST re-verify against current GitHub HEAD before coding.

## 4. Actors and trust boundaries

| Actor | May | Must not |
|-------|-----|----------|
| Client owner/admin | Manage own connections and accounts | Access other clients’ credentials or accounts |
| Estate-restricted staff | View permitted estate bank data | Mutate outside estateFilter |
| Co-op API / callback sender | Deliver data under verified contract | Select target client or bypass verification |
| Tycoon backend | Validate ownership, ingest, reconcile, audit | Log secrets; invent provider behaviour |

## 5. Normative keywords

MUST, MUST NOT, SHOULD, MAY, BLOCKED BY VERIFICATION, ACCEPTANCE CRITERIA, INVARIANT, NON-GOAL, VERIFIED, PROPOSED.

**OWNER DECISION** is reserved for genuinely open product choices. Ownership, identity, fail-closed validation, connection-scoped encrypted credential storage, multi-connection support, and G3 sole authority are **locked** and MUST NOT be reopened as OWNER DECISION items.

## 6. Product rules and data ownership

### 6.1 Connection versus bank account (LOCKED)

- One **BankConnection** belongs to exactly one Tycoon client and one provider.
- A client MAY have multiple independent connections to the same provider.
- One connection MAY authorize multiple **BankAccounts**.
- A **BankAccount** represents one physical bank account.
- One physical account MUST NOT be simultaneously registered to different Tycoon clients.
- Global physical-account identity constraint **PRESERVE:** unique `{provider, accountNumberHash}` unless a separately justified and approved migration is established.
- Each BankAccount has one current client, estate, and connection association.
- Estate reassignment is explicit and audited.
- Historical BankTransactions retain original ownership context (`clientId`, `estateId`, `bankAccountId` at ingest time).

### 6.2 Reconnect (LOCKED)

- Reconnecting the same physical account through another connection **belonging to the same client** MUST reuse the existing BankAccount record and preserve its `_id`.
- Cross-client transfer is not ordinary reconnect and is **not authorized** by this architecture.
- Disconnecting a connection MUST stop future sync and credential use without deleting historical BankAccount, BankTransaction, Payment, allocation, or Ledger records.

### 6.3 Credentials (LOCKED)

- Customer-specific bank API credentials MUST be scoped to their owning `BankConnection`.
- MUST NOT use shared global environment credentials as a fallback for customer-specific authentication.
- Durable customer credential material MUST be stored in the MongoDB `bankcredentials` collection as an AES-256-GCM encrypted envelope in `BankCredential`.
- `BankCredential._id` MUST equal the opaque `BankConnection.credentialsRef`; owner, provider and `credentialVersion` MUST match the referencing connection.
- Plaintext credential material MUST NOT be persisted in MongoDB, Redis, logs, API responses, or migration reports.
- The destination encryption key MUST be separate from the existing account-number encryption key and backed up independently of MongoDB.
- Redis MUST NOT be the credential source of truth or a cache for decrypted credentials. It remains limited to temporary infrastructure state.
- Authentication token state MUST be isolated by connection and credential version.
- Provider instances MUST NOT share customer authentication state through a provider-name singleton.

### 6.4 Financial hand-off (LOCKED)

- After durable BankTransaction persistence, CREDIT processing MUST use existing G3 reconciliation → accountingPosting paths only.
- G4 MUST NOT create Payment, PaymentAllocation, RentCharge, or Ledger rows outside that path.

## 7. Functional requirements

### Connection lifecycle

| ID | Requirement |
|----|-------------|
| G4-FR-CONN-001 | Authorized create/inspect/reauthorize/disconnect for BankConnection |
| G4-FR-CONN-002 | Connection status reflects auth health (e.g. active, reauth_required, disconnected, failed) without deleting history |
| G4-FR-CONN-003 | Credential version increments on secret rotation; prior token cache for that connection invalidated |

### Account linkage

| ID | Requirement |
|----|-------------|
| G4-FR-ACCT-001 | Link BankAccount to connection + estate under same client |
| G4-FR-ACCT-002 | Failed or unavailable account validation MUST NOT set account to `connected` / activated |
| G4-FR-ACCT-003 | Account-level API entitlements MUST be represented and checked before using a capability |
| G4-FR-ACCT-004 | Same-client physical reconnect updates existing row; preserves `_id` |

### Registry and adapters

| ID | Requirement |
|----|-------------|
| G4-FR-REG-001 | Capability APIs report only implemented + configured + verified capabilities |
| G4-FR-REG-002 | Connect attempts for unimplemented providers fail closed |
| G4-FR-REG-003 | Provider-specific auth, schemas, mapping, webhook verify stay inside the adapter |

### Ingestion and idempotency

| ID | Requirement |
|----|-------------|
| G4-FR-ING-001 | Poll and webhook share one normalize → ownership validate → durable persist → process pipeline |
| G4-FR-ING-002 | Direction MUST be explicit and validated; unknown/ambiguous direction MUST NOT default to CREDIT |
| G4-FR-ING-003 | Idempotency lookup MUST match the actual unique index key shape |
| G4-FR-ING-004 | Preserve unique `{provider, providerTransactionId}` until provider guarantees justify a staged change |
| G4-FR-ING-005 | Stored but unreconciled transactions remain retryable; sync success MUST NOT imply all posted |

### Synchronization

| ID | Requirement |
|----|-------------|
| G4-FR-SYNC-001 | Each account owns durable checkpoint metadata for last **accepted** work |
| G4-FR-SYNC-002 | Checkpoints MUST NOT advance past data that failed durable write |
| G4-FR-SYNC-003 | Scheduled and manual sync use the same account-level coordination |
| G4-FR-SYNC-004 | Stale workers MUST NOT overwrite newer checkpoint state (fencing / conditional writes) |

### Webhooks

| ID | Requirement |
|----|-------------|
| G4-FR-WH-001 | Requests pass the verified provider authentication mechanism before processing |
| G4-FR-WH-002 | Account resolution by verified account identity → exactly one connected account under an active connection |
| G4-FR-WH-003 | Cryptographic signatures only if official Co-op contract specifies them (**BLOCKED BY VERIFICATION** otherwise) |

### Authorization and redaction

| ID | Requirement |
|----|-------------|
| G4-FR-AUTHZ-001 | All authenticated bank APIs enforce client scope and estateFilter |
| G4-FR-AUTHZ-002 | Credential material, encryption keys, tokens and encrypted envelopes MUST NEVER appear in API responses, logs, or stored rawPayload headers |

## 8. Non-functional requirements

| ID | Requirement |
|----|-------------|
| G4-NFR-01 | MongoDB `BankCredential` encrypted-envelope storage; separate encryption-key custody and recovery |
| G4-NFR-02 | Existing ENCRYPTION_KEY discipline remains for account-number ciphertext / HMAC |
| G4-NFR-03 | Webhook rate limiting PRESERVE |
| G4-NFR-04 | Migrations: versioned, dry-run/preflight, allowlisted DB for execute |
| G4-NFR-05 | Tests: unit + disposable replica-set integration; G3 regression |
| G4-NFR-06 | Bank transaction retention beyond ten days is permitted |

## 9. Acceptance criteria (summary)

1. Two clients cannot observe each other’s credentials, tokens, or accounts.  
2. Two connections for the same client/provider cannot share token state.  
3. Duplicate webhook + poll yields at most one BankTransaction and at most one G3 Payment effect.  
4. Validation failure never activates an account.  
5. Same-client physical reconnect preserves BankAccount `_id`.  
6. Checkpoint does not advance past unaccepted pages.  
7. Unknown transaction direction is rejected, not credited.  
8. Unimplemented providers are not connectable.  
9. G3 tenancy isolation and allocation tests still pass.  
10. No secrets in logs or API bodies.

## 10. Delivery phases

1. Models, indexes, safe migrations  
2. Connection-scoped credentials and auth isolation  
3. Provider registry and adapter contract  
4. Co-op adapter (verified only)  
5. Shared ingestion and idempotency  
6. Account-scoped sync, checkpoints, recovery  
7. Webhook via shared pipeline  
8. G3 reconciliation regression  
9. API contract / frontend boundary  
10. Monitoring and production readiness  

## 11. External verification gates (remain BLOCKED until evidence)

| Gate | Until evidence |
|------|----------------|
| Co-op grant type, scopes, token TTL/refresh | No guessed scopes; gate live auth features |
| Account validation response semantics | Fail closed on unavailable/failed validation |
| Polled AccountTransactions item schema | Do not trust unverified mapper for production finance |
| TransactionId uniqueness scope | Do not change unique index |
| SendTransactionINS auth beyond Basic shared secret | Do not invent signatures |
| Callback subscription/retry guarantees | Capability flagged not provisioned if unknown |
| Pagination/window ordering | Do not invent checkpoint cursor semantics from guesses |

## 12. Frontend boundary

No frontend source in this backend repository. G4 defines backend HTTP contracts only.

## 13. Document control

`PRD.md`, `architecture.md`, and `architecture-summary.md` MUST remain consistent. Root G3 documents are not modified by G4. `SOURCE_CROSSWALK.md` records source→target mapping at lock time.

## G4 provider readiness and lab execution boundaries

**Verified implementation status as of 2026-11-12**

- `implemented` and `operationalReady` are separate states. An adapter existing does not authorize production traffic.
- COOP has an implemented adapter, but its overall `operationalReady` remains `false`. KCB, EQUITY and NCBA remain disabled shells. No bank provider is currently declared operational.
- COOP connection creation and account linking may use `COOP_BANK_LAB_MODE=1` only outside production. The default is disabled. The flag does not change the provider readiness profile.
- COOP FullStatement synchronization requires the account's `statement` entitlement or `poll` entitlement and the registered FullStatement strategy. AccountTransactions list polling remains disabled.
- Sync entitlement is revalidated during execution. Revocation of both polling and statement entitlements prevents continued synchronization.
- COOP webhook exposure requires webhook capability readiness or `COOP_WEBHOOK_LAB_OVERRIDE=1` outside production. The override never authorizes production exposure.
- Lab mode does not bypass credential authentication, account validation, tenant ownership, callback authentication, quarantine or shared transaction ingestion.
- The inbound Co-op INS Basic credential remains platform/application-level under the currently documented provider evidence. Do not represent it as a per-connection credential.
- Sandbox verification remains outstanding. Passing local tests is not evidence of a successful provider sandbox session or production approval.
## Co-op Connect 2.0.0 implementation requirements — 2026-11-20

The Co-op adapter is the first provider implementation of the existing G4 bank-connection model. Its normal customer credential boundary is the Co-op Consumer Key (CK) and Consumer Secret (SK), stored through the existing connection-scoped encrypted secrets path. These are not Tycoon Client IDs. Do not introduce a second credential store or accept a tenant-supplied owner identity.

The target behaviour is specified in `docs/provider-contracts/COOP_CONNECT_IMPLEMENTATION_TRACEABILITY.md`. That matrix is mandatory for implementation and test traceability. In particular:
- Strictly validate CK/SK; use the documented CK/SK-only `client_credentials` flow for normal onboarding. Keep grants/scopes resource-specific and trusted-configured. Do not guess scope, token TTL or production hosts.
- Correct resource paths and host boundaries; implement Account Validation's explicit valid/invalid semantics; preserve the account-number format contradiction as unresolved per-resource evidence.
- Normalize FullStatement through one canonical mapper for manual and scheduled ingestion. AccountTransactions polling, Balance and production webhook remain unavailable until their separate evidence/readiness gates pass.
- Enforce strategy-specific entitlements and the full provider readiness/lab policy. A poll entitlement cannot authorize FullStatement.
- Treat BankConnection as the parent authorization boundary for every BankAccount operation. Revalidate active parent ownership/provider and credential generation after provider calls and before ingestion; callback ingestion must do the same.
- Preserve staged credential rotation, compare-and-set promotion, secret owner/version checks, sync leases/fences, idempotent transaction ingestion and G3 reconciliation/posting rules.
- Map provider errors to stable safe categories and redact raw response/callback secrets from logs, quarantine, audit and DTOs.

The implementation order is backend contract/auth, backend canonical statement and lifecycle guards, backend test gate, explicit API contract checkpoint, frontend, then cross-repository regression. No source compilation, unit test or local mock constitutes Co-op sandbox or production verification.
