# Tycoon V2 Technical Architecture (2026-12-17) — authoritative programme direction

**Status:** Implemented for Batches 0–3 in the uncommitted backend workspace on top of baseline `a05b898` (not committed, deployed or migrated). Earlier sections in this file document the G4 bank-connection programme and remain authoritative for G4/G5 invariants (connection-scoped encrypted credentials, token isolation, provider readiness, shared ingestion idempotency, G3/G5 financial authority). This V2 section extends the platform and supersedes earlier product-scope framing.

**Implementation status (2026-12-19):** `UtilityReading`, `UtilityRate`, `ChargeAdjustment` and `BillingStatement` models/services/routes are implemented; additive `RentCharge`/config/plan/`Ledger`/`Estate`/`Tenant`/`SmsMessage` extensions are in place; exact BigInt half-up calculation lives in `src/utils/utilityCalculation.js`; reading/rate/metered/manual workflow routes are mounted at `/api/v1` via `billingWorkflow.routes.js`; `/reports/utilities`, gated `/reports/mpesa` and gated `/reports/banking` are implemented; platform missing-subscription repair is `POST /platform/clients/:clientId/subscription/repair`; SMS v3 statement-based templates with preview segments/statement identity and delivery metrics are implemented. The V2 migration script is dry-run by default and has not been executed; `assertV2IndexesAligned()` fails closed for V2 financial writers until applied. Security gates above are implemented, with Daraja callback verification kept closed until a provider verifier is wired. The reporting service in `src/services/report.service.js` additionally provides the executive dashboard and Reports V2 backend: backend-computed period comparisons and six-period trend, deterministic operational insights, portfolio/house/operations/tenancy movement/recent activity aggregates, enriched period-scoped `/reports/payments` and `/reports/sms`, and estate-scoped report reads via `clientContext` (`req.query.estateId` including `$in` for restricted users). Workspace read extensions are implemented in `estate.service.js` (`workspace()`), `house.service.js` and `tenant.service.js`; Money In read-model summary/breakdown/filter support lives in `paymentReceiptReadModel.service.js`; V2 index readiness failures are mapped by `errorHandler.js` to HTTP 503 `V2_BILLING_INDEXES_UNAVAILABLE` with safe diagnostics and read-only preflight guidance (`scripts/diagnostics/v2IndexPreflight.js`).

**Baselines:** backend `a05b898`, frontend `ebf912e`. **Ownership:** backend owns all financial records and rules, entitlement, estate scope, calculations, statement/adjustment/reading persistence, notification lifecycle, provider integrations and canonical reporting sources. Frontend consumes typed HTTP contracts through its shared client; see frontend `architecture.md` V2 section for presentation/navigation/capability UX.

### 1. Current implementation to preserve (verified at baseline)

- Express API `/api/v1`; MongoDB + Redis; cookie sessions (`connect-mongo`); CSRF middleware; `authenticate` → `clientContext` (estate scope) → `authorize` roles → `requireProduct` (BANKING/MPESA) → `validate` (Zod).
- Financial engine: `RentCharge` identity `{tenancyId, period, chargeType, description}` guarded by partial unique index and exact readiness checks (`rentChargeIndexDefinitions.js`, `billingIndexReadiness.js`); `ensureChargeAndLedger` rejects non-positive amounts and posts `Ledger` CHARGE negative; payment/allocation (`allocation.js`, `crossTenancyAllocation.js` order RENT→WATER→ELECTRICITY→OTHER oldest period first), tenant credit (`TenantCreditMovement`, `settleTenantAccount`), deposits, `accountingPosting` projection (`balance = amountDueCents - paid`), integrity verifier, receipt read model.
- Rent cycle: `YYYY-MM` Nairobi period; due-day calendar-day window (`date.js`); eligibility by tenancy overlap (`tenancyEligibility.js`); automatic generation current/next period with late joiner next cycle/no proration; `ensureChargesForHouse` ambiguity guard; `generateChargesForEstate` currently lacks equivalent handover guard; one ACTIVE tenancy per house; move closes old/open new at same timestamp.
- Billing config: `HouseType`/`HouseTypePlanVersion`/`HouseBillingConfig` fixed `WATER/ELECTRICITY/OTHER` lines only; plan versioning prospective/immutable.
- SMS: `SmsMessage` queue with unique idempotency key, retry/backoff, G5 protected envelope/lease, `notificationVersion`; hourly job auto-queues billing notifications; totals-only v2 template; shared `smsBilling.js`; standard dispatch claim/process without stale-processing reclaim; Celcom returns message id only.
- Entitlement: `entitlement.service.js` `checkEntitlement` = active client + `Subscription.products`; enforced by `requireProduct` on bank/connection/mpesa routes and workers; no new flags.
- Reports: `/reports/*` currently ungated at route level; `billedVsPaid` groups by chargeType; `managementSummary`, `bankTransactions`, `sms`, dashboard aggregates.
- Platform: client/subscription/entitlement admin; some clients cannot be assigned products if subscription row missing.

### 2. New data models (implemented)

| Model | Ownership / purpose | Key fields, constraints |
|---|---|---|
| `UtilityReading` | House-scoped reading for a tenancy/period/utility; **no physical meter registry** | `clientId, estateId, houseId, utilityType (WATER|ELECTRICITY), tenancyId, period, kind (REGULAR|CLOSING|OPENING|RESET|CORRECTION), status (RECORDED|APPROVED|REJECTED|SUPERSEDED), previousReadingMilli, currentReadingMilli, consumptionMilli, readingAt, previousReadingId, billable, baselineReason (INITIAL|METER_REPLACED|MOVE_IN|CORRECTION), meterReference?` free text only, `supersedesReadingId, note, capturedBy/approvedBy/approvedAt`. Partial unique index `{houseId, utilityType, tenancyId, period}` for approved billable readings; partial unique for approved boundary kind; query indexes `{clientId, estateId, period, status}`, `{houseId, utilityType, readingAt:-1}`. |
| `UtilityRate` | Estate+utility effective-dated tariff | `clientId, estateId, utilityType, unit, rateMilliCentsPerUnit (int >0), effectiveFromPeriod (YYYY-MM), version, createdBy, note`; immutable append-only; unique `{clientId, estateId, utilityType, effectiveFromPeriod, version}`; resolution latest `effectiveFromPeriod <= period`. |
| `ChargeAdjustment` | Immutable signed correction against a charge | `clientId, estateId, houseId, tenantId, tenancyId, targetChargeId, period, direction (DEBIT|CREDIT), amountCents (positive safe int), reasonCode, note, idempotencyKey, status (POSTED|REVERSED), createdBy, approvedBy, postedAt, ledgerEntryId, statementId, statementRevision`; unique `{clientId, idempotencyKey}`; indexes on charge/tenancy/period. |
| `BillingStatement` | Immutable issued statement revision document (never financial authority) | `clientId, estateId, houseId, tenantId, tenancyId, period, revision (>=1), statementKey, previousStatementId, issuedAt, issuedBy, reason, dueDate, lineItems[] (immutable snapshots: chargeId?, adjustmentId?, chargeType, description, billingMethod, amountDueCents/adjustmentCents, reading/rate snapshot, calculationText), totals snapshots, chargeIds[], adjustmentIds[]`; unique `{clientId, tenancyId, period, revision}`; indexes for estate/period/charge/adjustment lookup. Current = max revision; no mutable isCurrent flag. |

### 3. Extensions to existing models (additive only)

- `RentCharge`: `billingMethod` default `FIXED`; `unit`, `previousReadingMilli`, `currentReadingMilli`, `consumptionMilli`, `readingId`, `rateId`, `rateMilliCentsPerUnit`, `manualReason`, `adjustmentCents`, `adjustmentRev`. **Identity/index unchanged**; `amountDueCents` and snapshots immutable after insert; projections update only paid/balance/status/adjustment fields.
- `HouseBillingConfig`/`HouseTypePlanVersion`: `billingMethod` default `FIXED`, unit/label; relax amount min validation for non-fixed lines; existing fixed rows/plans unchanged; uniqueness by chargeType+description preserved.
- `Ledger`: add `ChargeAdjustment` to `referenceType` enum additively; extend `postEntry` transaction/tenancy/source-reference guards to `MANUAL_ADJUSTMENT`; existing unique idempotency `{clientId, referenceType, referenceId, entryType}` and running-balance chain preserved; no new account category.
- `Estate`: `billingSmsMode ('MANUAL'|'AUTO')` default `MANUAL`; optional `Tenant.smsOptOut` (decision).
- `SmsMessage`: `statementId`, `statementRevision`, `templateVersion`; existing idempotency/retry/G5 fields unchanged; statement-based idempotency key deterministic on statement id/revision/template version.
- `TenantCreditMovement`: use reserved `ADJUSTMENT` type for credit-adjustment excess; no schema break.
- Read models/verifier: projection formula becomes `netDue = amountDueCents + adjustmentCents`, `balance = netDue - paid`, `status = statusAfterPayment(netDue, paid)`; update `tenantCredit.service.js`, `accountingPosting.service.js`, `integrityVerifier.service.js`, receipt/account/report DTOs accordingly.

### 4. Calculation and precision contract (implemented helpers)

All utility arithmetic backend-only, integer/BigInt, no floats (do not use `money.toCents`):

```
reading scale = 1000 (thousandths of unit)
rate scale    = 1000 (milli-cents per unit: 1/1000 cent)
consumptionMilli = currentReadingMilli - previousReadingMilli (>=0)
chargeCents = roundHalfUp(BigInt(consumptionMilli) * BigInt(rateMilliCents) / 1_000_000n)
roundHalfUp(n,d): q=n/d, r=n%d; q + (r*2n >= d ? 1n : 0n)
```

Parse reading strings strict `^-?\d+(\.\d{1,3})?$`, rate strings strict up to 5 KSh decimals into integer milli-cents; reject negatives/extra decimals. Reject negative consumption. Reject rounded result outside `Number.MAX_SAFE_INTEGER`/configured charge cap (overflow error, never clamp/truncate). A 0-cent rounded result creates no charge line (logged; no carry unless owner later approves). Per-line rounding; statement totals sum integer cents. Snapshot all inputs/rate/rounding on `RentCharge` and statement lines. Worked cases: 30.250 units × KSh 50.00 = 30,250×5,000,000/1,000,000 = 151,250 cents (KSh 1,512.50); 30.250 × KSh 0.125 = 378.125 → half-up 378 cents; 1.000 × KSh 0.005 = 0.5 → 1 cent; 0.001 × KSh 0.005 = 0.0005 → 0 cents/no line.

### 5. Services, workflows and APIs (implemented; representative contract)

- **Readings:** capture (scope validates client/estate/house/tenancy chain; previous defaults from latest approved house+utility or boundary), approve (single approved billable per identity), correct (supersede + reason + owner/admin + audit; quote adjustment if charged). API: `GET/POST /houses/:houseId/readings`, `GET /readings?estateId&houseId&period&status`, `POST /readings/:id/approve`, `POST /readings/:id/correct`.
- **Rates:** estate utility rate list/create/update-as-new-version, effective periods. API: `GET/POST/PUT /utility-rates` (owner/admin write).
- **Utility billing:** preview computes approved metered lines + fixed lines and reports missing-reading exceptions; finalize creates/extents charges via existing charge/ledger/readiness/transaction pipeline and issues statement revision. Manual utility charge path owner/admin with reason/note. API: `POST /billing/utilities/preview`, `POST /billing/utilities/finalize`, `POST /houses/:houseId/manual-utility-charges`; existing `/billing/generate` extended to include utilities additively.
- **Adjustments:** owner/admin with client idempotency key; transaction locks charge (`adjustmentRev` bump), computes applied credit vs excess, posts `MANUAL_ADJUSTMENT` entry (DEBIT negative / CREDIT positive applied portion), creates `TenantCreditMovement.ADJUSTMENT` for excess (settlement flow unchanged), updates projection, writes audit, creates next statement revision and links adjustment. API: `POST /charges/:id/adjustments`; statement/revision returned.
- **Statements:** issuance and revision lifecycle per tenancy+period from committed charge set; list/detail with live balance/status alongside immutable snapshot; historical periods absent statements stay readable through existing charge APIs or lazy derived read only if explicitly chosen. API: `GET /tenants/:id/statements`, `GET /statements/:id`.
- **Handover protection:** enforce one billable tenancy per house+period in generation (`generateChargesForEstate` and related paths) with explicit rule and regression tests; closing reading on outgoing tenancy, opening baseline on incoming; no overlapping consumption. Default: outgoing owns same-day due-date period (pending owner confirmation; isolated constant/decision).
- **Notifications/SMS:** statement-driven queue replaces unconditional post-generation billing SMS; settings API `GET/PUT /notification-settings` (estate mode, tenant opt-out decision); template `billing_notification:v3` renders statement snapshot and validates cents/readings/rates fail-closed; preview returns text/segments/statement identity; standard dispatch stale-`processing` reclaim via `processingStartedAt` timeout; `SmsMessage` statement fields; delivery metrics aggregates. Existing `/sms/*` retained; statement send endpoint added.
- **Reports and executive dashboard (implemented):** `/reports/dashboard` and `/reports/management` accept `period=YYYY-MM` (Nairobi calendar month, default current) and are estate-scoped through `clientContext` (`req.query.estateId`). Dashboard payload includes `period`, `generatedAt`, `scope`, `previousPeriod`, backend `comparisons`, six-period `trend`, `rent`, `portfolio`/`houses`, `status`, `operations` (pending utility readings, utility billed/balance, separate WATER m³ and ELECTRICITY kWh consumption, tenancy moves, unclassified houses), `tenancyMovements`, `recentActivity`, enriched `recentPayments`, `byEstate`, `byHouseType`, `bank`, period-scoped full `sms`, `statementSummary`, `alerts`, `insights` and `tenantsWithOutstandingCount`. Management adds `arrears`, `billedVsPaid` and `utilities`, and composes entitled `mpesa`/`banking` sections only.
  - **Comparisons:** computed server-side against the immediately preceding month in the same scope; amount comparisons return `available/currentCents/previousCents/deltaCents/deltaPercent/direction/higherIsBetter`, rate comparisons return percentage-point deltas. When `previousRow.chargeCount === 0`, amount comparisons are explicitly unavailable with reason `"No charges were recorded for the previous period, so an amount comparison is not defined."`; rate comparisons are unavailable when either period has no billed charges. Total arrears and occupancy comparisons return unavailable with explicit no-historical-snapshot reasons. Frontend never recalculates comparisons.
  - **Deterministic insights:** server-computed from live records; shape `{id, title, description, count, countLabel, secondaryCount, secondaryCountLabel, amountCents, reason, severity, href, actionLabel, source, requiresProduct}`, sorted by severity, amount, count and id. Rules: `arrears` (RentCharge UNPAID/PARTIAL positive balance; critical when overdue), `pending_readings` (UtilityReading RECORDED for period), `unmatched_bank` (BankTransaction UNMATCHED, requires `BANKING`), `failed_sms` (SmsMessage failed in period), `vacant_houses`, `unclassified_houses`. An empty array means rules evaluated to zero; a missing field means insight data unavailable.
  - **Additional report endpoints:** `GET /reports/utilities` (approved readings consumption m³/kWh separate, pending readings, rates, keyed `byUtilityType` map with separate utility slices), `POST/GET /reports/payments?period=&limit=` (confirmed `Payment` rows for period, estate-scoped, enriched with estate/house/tenant names, limit capped 500), `GET /reports/sms?period=` (period-scoped message lifecycle totals; `pending = queued + processing`; `attempted = sent + failed + unknown`; `deliveryRatePercent = sent ÷ attempted` or null when nothing attempted; enriched records up to 100), `/reports/mpesa` guarded `requireProduct('MPESA')`, `/reports/banking` guarded `requireProduct('BANKING')`. Every metric maps to named collections (`RentCharge`/`ChargeAdjustment`, `UtilityReading`/`UtilityRate`, `House`/`Tenancy`/`HouseType`, `Payment`, `SmsMessage`, `MpesaTransaction`, `BankTransaction`/`BankAccount`/`BankConnection`, `BillingStatement` document counts only); missing/unknown returns null/not available, never fabricated as zero; water m³ and electricity kWh are never summed.
- **Workspace read contracts and Money In diagnostics (implemented):** `GET /estates/:id/workspace` returns identity/config, period occupancy/collection metrics, inventory, tenants, movements, by-house-type breakdown, utility summary/rates/readings, recent confirmed receipts, activity and deterministic insights, all scoped by `clientId` + `estateFilter`. Utility totals strictly split `WATER` and `ELECTRICITY` from non-utility `OTHER` (`utilities.byType`, `utilities.other`, `utilities.ratesByType`, `chargeBreakdown`); activity merges audit events with persisted estate-scoped domain records (tenancy moves, statements, adjustments, allocations, approved readings) and filters sensitive metadata. `GET /houses` accepts opt-in `isActive=true|false` and `status=inactive` without silently hiding inactive houses when omitted, and returns `isActive` occupancy/state. `GET /houses/:id` and `GET /tenants/:id` are extended additively with occupancy/state, grouped billing configs, tenancy histories, charge attribution/snapshots, readings/outstanding work, strict utility summaries (`byType.WATER|ELECTRICITY`, separate `other`, current-period/all-period where applicable), statements, adjustments, payment allocation/credit details and activity. `GET /payments` canonical receipt list adds `search`, `sort`, `allocation`, `reconciliation`, `tenderMethod`, `period`/`startDate`/`endDate` filters plus backend-computed `summary` (received vs receipt-applied vs credit-applied vs new credit; period charges billed/paid/outstanding/open/overdue), `breakdowns` (source/status/tender/allocation/exceptions) and `appliedFilters`; reversed/void rows and provider evidence remain excluded/separate. `errorHandler.js` maps `V2_BILLING_INDEXES_MISALIGNED` from `assertV2IndexesAligned()` to HTTP 503 `V2_BILLING_INDEXES_UNAVAILABLE` with safe details/remediation; `scripts/diagnostics/v2IndexPreflight.js` is read-only and never creates/drops indexes or runs migrations. No client-side financial arithmetic is introduced.
- **Capability/API:** keep `/subscription` as frontend capability source (optional additive product summary on `/auth/me`); platform missing-subscription repair endpoint/UI only through existing platform authority; no new flags.

### 6. Permissions and isolation

All new routes follow `authenticate → clientContext → authorize → validate`; product-specific routes add `requireProduct`; every query scoped by `clientId` + estateFilter and verifies house/tenancy/charge/statement chain. Capture/approve/correct readings, rates, manual charges, adjustments, notification settings: owner/admin (STAFF read-only initially pending decision). Reads estate-scoped. No frontend visibility reliance; audit writes transactional for approvals/adjustments/statement issuance/settings.

### 7. Migrations, index readiness and compatibility

- Additive schema defaults only; legacy fixed configs/charges resolve `FIXED`; no historical amount/snapshot rewrite; legacy `MONTHLY_RENT`/`HOUSE_CONFIG` paths preserved.
- No `RentCharge` primary index migration; existing exact-target readiness remains blocking.
- New collections require explicit manifest-controlled migrations under `scripts/migrations` following existing dry-run/preflight/allowlist pattern, plus readiness inspections registered in `ensureIndexes.js`/index readiness reports and fail-closed financial writes until aligned; do not rely on Mongoose autoIndex; never run migrations against unsafe/non-test DB.
- New readiness inspections also surfaced in `/ready` (Batch 0); statement historical backfill optional/lazy; old SMS rows null statement link remain readable; rollback additive via disable controls, no dual writes.

### 8. Security and reliability (Batch 0 backend gates)

Implement before new financial features: Daraja callback authentication (port proven verifier seam from `origin/fix/g5-daraja-pull-contract` commit `57733b7` or keep callbacks closed; no unauthenticated handling); strict CSRF requiring header/cookie match on every mutation including allow-listed Origin; `session.regenerate` on login before setting userId/save; account-scoped auth throttling with bounded state (per-IP remains; fail-open auth path addressed with bounded local/account state and monitoring); `/ready` include `areFinancialIndexesReady()` and session-store readiness (liveness separate); gate `/api-docs` in production; production config validation fail-fast (no localhost `FRONTEND_URL` default in production, required secrets/URLs); `start` uses `node src/server.js` (nodemon dev-only); keep existing `updateStaff` estate ownership validation in `auth.service.js` and enforce estateFilter in connection list/get/account linking/statement/sync (bank connection list is currently client-only; account connect estateId from body must be within estateFilter); CI pipeline, restore missing test install, triage failing unit suites honestly; audit gate; frontend-facing 401/session expiry behavior. Preserve existing G4/G5 invariants. Longer-term: alerts/runbooks, backup/restore verification, large service splitting, pagination/query optimization, unused dependency cleanup.

### 9. Acceptance criteria and roadmap

Acceptance: fixed billing unchanged; exact BigInt/half-up/overflow parser tests; reading identity/baseline/handover guard; no negative RentCharge; adjustment DEBIT/CREDIT ledger/projection/credit/cash-accuracy/idempotency; immutable statement revisions and SMS revision linkage; SMS policy/preview segments/retry recovery/independence; gated M-PESA/banking reports and authoritative sources with no double counting; dashboard/Reports V2 return backend-computed comparisons (explicit unavailable reasons when undefined), deterministic insights with counts/reasons/sources, separate water/electricity consumption, period-scoped SMS/payments reports, and preserve missing-vs-zero semantics; Batch 0 gates closed with CI green; audit and estate isolation. Roadmap: Batch 0 security/reliability/frontend-contract support; Batch 1 statements/adjustments/fixed+manual/SMS/Money In/report metrics; Batch 2 metered readings/rates/calc/migrations/readiness/consumption reports; Batch 3 M-Pesa/banking ops/reports/platform improvements. Unresolved business decisions are listed in `PRD.md` V2 §10 and frontend PRD V2 §15; isolate defaults pending sign-off.

---

# G4 Technical Architecture: Bank Connections and Co-op Integration

**Status:** Architecture locked for implementation.  
**Repository:** `jolla3/tycoon-estates-backend`  
**Verified GitHub `main` HEAD:** `e0b49c2f122be7ae3ed14eaba9eecfeacee7ce13` (`v2.0.3`)  
**Workspace baseline:** Diff-clean vs HEAD for `src/`, `tests/`, `scripts/`, package files.  
**Requirements:** `PRD.md` · **Agent constraints:** `architecture-summary.md` · **Crosswalk:** `SOURCE_CROSSWALK.md`

## 1. Architecture objective and boundary

G4 introduces a connection-scoped, provider-neutral bank integration layer while retaining the G3 tenancy-aware accounting engine. Responsibilities:

1. **Connection management** — client ownership, credential **references**, auth lifecycle, health.  
2. **Bank-account mapping** — physical account identity, client/estate association, current connection.  
3. **Provider transport** — adapter-local auth, requests, schema validation, webhook verification, mapping, capability declaration.  
4. **Shared ingestion + finance hand-off** — normalize, ownership validate, durable idempotent persist, recoverable process, G3 reconciliation/accountingPosting only.

MUST NOT introduce a second payment or ledger engine. Co-op is the only G4 adapter. Daraja/M-PESA is G5.

## 2. Source baseline (VERIFIED at e0b49c2; recheck before coding)

| Path | Observation | G4 treatment |
|------|-------------|--------------|
| `src/models/BankAccount.js` | client/estate/provider; encrypt+hash; unique `{provider, accountNumberHash}`; connectionStatus; lastSyncedAt | EXTEND: connectionId, sync checkpoint/lock, entitlements; fail-closed activation |
| `src/models/BankTransaction.js` | unique `{provider, providerTransactionId}`; processingState + unused claim fields; matchedTenancyId | EXTEND carefully; PRESERVE unique index until evidence |
| `src/services/banking/bank.factory.js` | COOP implemented; singleton by provider name | REFACTOR: connection-scoped auth context |
| `src/services/banking/providers/coop/*` | Env credentials; password grant; Basic webhook secret; polled schema unverified | REFACTOR injection; gate unverified paths |
| `src/services/bank.service.js` | storeAndReconcile; connect may ignore validation failure; lastSyncedAt after return | REFACTOR orchestration; fail closed; checkpoints |
| `src/routes/webhook.routes.js` | Co-op-specific; duplicates persist loop | REFACTOR to shared pipeline |
| `src/utils/idempotency.js` | Single-field key | REFACTOR to match unique index |
| `src/services/reconciliation.service.js` + `accountingPosting.service.js` | G3 authority | **PRESERVE** |
| BankConnection | Absent | **ADD** |

### 2.1 Source defects the architecture closes

1. Global env + provider-name singleton token cache.  
2. Validation failure still activates `connected`.  
3. Idempotency find key weaker than unique index.  
4. Duplicated webhook/sync ingestion.  
5. `lastSyncedAt` is not a durable accepted-work checkpoint.  
6. No connection or entitlements model.  
7. Unimplemented providers allowed by validator enum at API edge.

## 3. Target domain model

### 3.1 BankConnection — ADD

```
BankConnection {
  clientId: ObjectId (required, indexed)
  provider: 'COOP' | 'KCB' | 'EQUITY' | 'NCBA' (required)
  displayName?: string
  status: pending | active | reauth_required | disconnected | failed
  // MongoDB BankCredential reference — NOT the secret material itself
  credentialsRef: string (required)          // equals BankCredential._id
  credentialVersion: number (required)     // monotonic; bumps on rotate
  authMeta: {
    tokenExpiresAt?, lastAuthAt?, lastAuthError?, externalClientId?
  }
  createdByUserId?, updatedByUserId?
  timestamps
}
```

**Indexes (PROPOSED):** `{ clientId: 1, provider: 1, status: 1 }`.  
Multiple active connections per client+provider are **allowed**.

### 3.2 BankAccount — EXTEND

**PRESERVE:** `clientId`, `estateId`, `provider`, encrypted account number, `accountNumberHash`, currency, accountName, timestamps, unique `{provider, accountNumberHash}`.

**ADD:**

- `connectionId` (required for new G4-managed rows; indexed)
- `entitlements` (explicit capability flags the account is authorized to use — e.g. poll, statement, webhook ingest)
- Sync metadata (embedded preferred):

```
sync: {
  lastAttemptAt?, lastSuccessAt?, lastError?,
  checkpoint: { type, value, acceptedThrough? },
  lockOwner?, lockExpiresAt?, fenceToken?
}
```

**Status policy (LOCKED):**  
`connectionStatus` (or successor activation field) MUST NOT become activated/`connected` when account validation fails or is unavailable.

**Identity (LOCKED):**  
Physical uniqueness remains global `{provider, accountNumberHash}`. Same-client reconnect **updates** the existing document and **preserves `_id`**. Cross-client transfer is out of scope.

**INVARIANT:** `BankAccount.clientId` equals `BankConnection.clientId`; providers match; `connectionId` references that connection.

### 3.3 BankTransaction — EXTEND carefully

**PRESERVE:** processingState machine (`RECEIVED`, `CLAIMED`, `POSTED`, `FAILED_RETRYABLE`, `FAILED_TERMINAL`, `MANUAL_REVIEW`), match fields, rawPayload storage policy (no secrets in payload), unique `{provider, providerTransactionId}`.

**Direction (LOCKED):** Event direction MUST be explicit and validated at normalization. Unknown or ambiguous direction MUST be rejected — **never** defaulted to `CREDIT`.

**Claim fields:** PRESERVE `processingClaimToken` / `processingClaimExpiresAt`; wire when concurrent processors need them.

**Optional denormalized `connectionId`:** MAY store for ops queries; not required for G3 posting.

### 3.4 Synchronization state

Start **embedded** on BankAccount.sync. Do **not** add BankSyncState/BankSyncRun collections unless verified multi-stream or durable run-history requirements appear and are approved.

**Checkpoint rules (LOCKED):**

1. Represents highest **durably accepted** position.  
2. Advance only after successful idempotent persistence of accepted items.  
3. Reconcile failure after persist → leave transaction retryable; report failures; do not claim “all posted.”  
4. Do not advance checkpoint if the page/batch durable write failed.  
5. Overlap polls rely on idempotent persistence.  
6. Account-level lock with expiry; fencing/conditional writes so stale workers cannot overwrite newer checkpoint state.  
7. Manual and scheduled sync share the same coordination path.

## 4. Credentials, encryption, and tokens

### 4.1 Durable credential storage (LOCKED)

- `BankConnection.credentialsRef` is an opaque reference equal to `BankCredential._id`.
- `BankCredential` is stored in MongoDB collection `bankcredentials`, separate from `BankConnection`.
- Each record binds `credentialsRef`, `clientId`, `provider`, and `credentialVersion` to an encrypted envelope.
- The envelope uses AES-256-GCM with a 12-byte random IV, a 16-byte authentication tag, and a key identifier.
- Authenticated associated data binds the envelope to its format/version, credential reference, client, provider, and credential version. Copying ciphertext to another identity MUST fail authenticated decryption.
- The destination key is supplied as `BANK_SECRETS_ENCRYPTION_KEY` (32 bytes represented as 64 hexadecimal characters). `BANK_SECRETS_ENCRYPTION_KEY_PREVIOUS` is read-only compatibility for controlled key rewrapping.
- The destination key MUST be backed up independently of MongoDB and MUST NOT be stored in MongoDB, Redis, source control, or ordinary application logs.
- Plaintext credential material MUST exist only in the process memory required to authenticate the provider. It MUST NOT be persisted or cached in Redis.
- `BankCredential` API serialization MUST NOT expose its `_id` or encrypted envelope. A serialization transform is defense in depth, not a substitute for access control.

### 4.2 Credential classes

1. **Platform secrets** (`ENCRYPTION_KEY`, session secrets) — process environment.
2. **Customer connection credentials** — encrypted MongoDB `BankCredential` records; `BankConnection` stores the matching reference and credential version.
3. **Legacy migration-only secrets** — the previous Redis encryption keys and legacy Redis URL supplied separately as `LEGACY_BANK_SECRETS_ENCRYPTION_KEY`, `LEGACY_BANK_SECRETS_ENCRYPTION_KEY_PREVIOUS`, and `LEGACY_REDIS_URL`. These are source-decryption inputs only, not destination keys.
4. **Prohibited in product UX:** retail online/mobile banking password, PIN, OTP, card numbers.

The old Redis implementation used `BANK_SECRETS_ENCRYPTION_KEY` and its `_PREVIOUS` counterpart for the legacy Redis envelope. During migration, operators MUST supply those old values through the distinct `LEGACY_*` names and configure a separate destination `BANK_SECRETS_ENCRYPTION_KEY`. The migration MUST NOT silently reuse, infer, or alias source and destination keys. Source and destination keyrings MUST be validated as distinct.

Global `COOP_*` env may remain for **platform bootstrap / non-customer** tooling only. Customer traffic MUST NOT fall back to global env credentials.

Redis is non-authoritative temporary infrastructure for locks, rate limits, metrics and loss-tolerant cache state only. It MUST NOT store new customer credentials or decrypted credential material. The migration reader accepts only an injected Redis dependency exposing `GET`; it MUST NOT import or initialize the application's general-purpose Redis singleton. This code-level restriction is not a server-side Redis ACL.

### 4.3 Account numbers

**PRESERVE** `encryptionUtil` AES-256-GCM + HMAC `hashForLookup` for account numbers. This remains separate from the `BankCredential` key and envelope.

### 4.4 Token isolation (LOCKED)

- Cache key includes BankConnection identity **and** `credentialVersion`.
- Credential rotation invalidates only that connection’s token state.
- Two COOP connections MUST NOT share access/refresh token state.
- `getBankProvider(providerName)` singleton cache is **insufficient**; use connection-scoped auth context or pass explicit connection context into adapter operations.
- Never log token or secret material.

## 5. Provider registry and adapter contract

**PRESERVE** `bank.interface.js` shape.

Registry remains in-code (not a DB catalog). Expose `implemented` and capability flags only when verified. Client-facing list filters to implemented + configured.

Unimplemented providers: fail closed at connect.

## 6. Shared transaction ingestion pipeline

```
provider raw
  → adapter.verify (webhook only)
  → adapter.normalize (direction required; reject unknown)
  → ownership validate (client, estate, account, connection active, entitlements)
  → idempotent BankTransaction persistence (key = unique index shape)
  → process CREDIT via reconciliationService → accountingPosting (G3)
```

Polling skips webhook verify but uses the same normalize → validate → persist → process stages.

**Idempotency (LOCKED):** Lookup and create keys MUST match the unique index (`provider` + `providerTransactionId` today). Fix the current single-field `withIdempotency` usage.

**Index change:** BLOCKED BY VERIFICATION on TransactionId scope. Any change requires duplicate preflight migration.

## 7. Co-op adapter

### 7.1 Implemented surface in source (transport only)

AccountTransactions, AccountFullStatement, AccountBalance, AccountValidation, SendTransactionINS inbound.

### 7.2 BLOCKED BY VERIFICATION

Grant parameters, scope strings, token TTL/refresh, polled item schema, TransactionId uniqueness scope, INS authentication beyond Basic shared-secret equality, callback subscription/retry guarantees, pagination ordering guarantees.

Do not invent cryptographic webhook signatures. Document transitional Basic shared-secret control as limited until official contract says otherwise.

### 7.3 Operational gating

Until gates pass, keep corresponding live capabilities disabled or explicitly “not provisioned” in API health.

## 8. Synchronization architecture

- Account-level coordination for job + manual sync.  
- Reuse scheduler distributed lock for job-level multi-instance safety; add per-account sync lock/fence for checkpoint integrity.  
- Partial failure reporting in API/metrics.  
- `bankSync.job.js` continues iterating eligible accounts but must respect connection active + account activated + entitlements + locks.

## 9. G3 financial invariants (PRESERVE)

- Tenancy is the financial ownership boundary.  
- Allocations cannot cross tenancies.  
- MongoDB transactions required for multi-document financial writes; fail closed without them.  
- PaymentAllocation rows authoritative for allocation totals.  
- Bank path creates at most one Payment per BankTransaction via existing reconciliation logic.  
- DEBIT events are not auto-posted as rent payments.  
- Ambiguous matches → UNMATCHED / MANUAL_REVIEW, never guess current house tenant.

## 10. API contract (backend)

Illustrative surface (names may follow existing `/bank` prefix conventions):

- Connection CRUD-ish: create, list, get, reauthorize, disconnect (no secret material in responses).  
- Account link/list/get; sync; statement import.  
- Webhook: provider-specific path (e.g. `/banks/coop/transactions`) → shared pipeline.  
- Reports: bank transactions with estateFilter.

All authenticated routes PRESERVE session auth, clientContext, authorize roles, estateFilter.

Frontend repository is external; OpenAPI updated in phase 9.

## 11. Migration and rollout

### 11.1 General

- Versioned scripts under `scripts/migrations/`.  
- Dry-run/preflight by default; execute only on allowlisted disposable or explicitly approved DBs.  
- Never drop identity indexes on application startup.

### 11.2 Phase 1 expectations

1. Add BankConnection collection.  
2. Add BankAccount.connectionId (nullable during migration window), sync metadata, entitlements fields.  
3. Document reconnect-in-place rules; do not break `{provider, accountNumberHash}` uniqueness.  
4. Backfill strategy for existing BankAccounts: explicit migration design (synthetic connection per client from platform bootstrap refs vs require reconnect) — implement only with clear, tested mapping; do not invent ownership from provider name alone.  
5. No change to BankTransaction unique index in Phase 1 unless preflight proves necessity and safety.  
6. Tests for model constraints and migration preflight.

### 11.3 Credential storage and legacy Redis migration

The target credential store is MongoDB `BankCredential`; the earlier external-secrets-manager target is superseded by this decision. `BankConnection.credentialsRef` remains unchanged and resolves to `BankCredential._id`.

The one-time legacy migration MUST:

1. Use every persisted `BankConnection` with a credential reference as its inventory source, including disconnected, failed, pending and reauthentication-required connections. Do not limit inventory to active connections.
2. Read each exact `tycoon:bank:secret:<credentialsRef>` key using one Redis `GET`. Do not use `SCAN`, `KEYS`, wildcard discovery, or unreferenced Redis values as the inventory.
3. Decrypt the legacy `tycoon-bank-secret` v1 envelope using explicitly supplied legacy source key(s), with its original AAD `tycoon-bank-secret:1:<credentialsRef>`.
4. Require the decrypted legacy `credentialVersion` to be present, a valid positive integer, and exactly equal to the persisted `BankConnection.credentialVersion`. A missing or null legacy version MUST NOT be inferred from Mongo; classify it for explicit reauthorization.
5. Import through the create-only `importConnectionSecret()` operation. Preserve the existing reference, client, provider and version. Never update the `BankConnection` document, status, timestamps, account links or authentication metadata as part of migration.
6. Verify the encrypted Mongo record by owner-scoped read-back and authenticated decryption. Exact repeated imports may be reported as already present; mismatched owner/provider/version/material MUST be a conflict.
7. Classify missing Redis keys, unknown legacy keys, malformed envelopes, failed authentication tags, version mismatch, duplicate-reference conflicts and uncertain writes separately. Never fabricate credentials or silently fall back to global environment values.
8. Never delete Redis source values automatically. Do not scan or purge orphan Redis values as part of this migration. Source cleanup requires a separate approved retention and recovery decision after verified backup and restore evidence.

The runner MUST default to dry-run. Dry-run may read the Mongo inventory and exact Redis references but MUST NOT write to either store. Execute mode MUST require an explicit operator acknowledgement and exact expected destination database-name match, with no loose URI substring check or `ALLOW_PROD` override. It MUST print only redacted counts and classifications, never references, plaintext, ciphertext, key values, or connection strings.

Before execute, require a recoverable MongoDB backup and independent secure backup of the destination encryption key, plus a tested restore procedure. Pause connection creation and reauthorization for the migration window, or implement and verify an inventory-stability check so references and versions cannot change unnoticed during import. No bank-provider authentication/API calls are part of migration.

Render Free Key Value has no persistence; with an eviction policy such as `allkeys-lru`, legacy source keys may be evicted. Missing source keys are unrecoverable from Redis and require explicit customer reauthorization. Do not treat Redis as a backup or durable credential store.

## 12. Security and operations

- Redact plaintext credentials, encrypted envelopes, encryption keys, tokens, Authorization headers, and legacy Redis connection details from logs and errors.  
- rawPayload MUST NOT store webhook auth secrets.  
- Metrics: sync attempts/success, checkpoint lag, webhook accept/reject, reconcile retry depth, auth failures per connection.  
- Distinct states: provider outage, auth rejection, malformed transaction, validation failure, callback not provisioned, reconciliation failure.

## 13. Test architecture

| Area | Evidence |
|------|----------|
| Registry | Unimplemented providers not connectable |
| Credential isolation | Two connections cannot share token state; no secret serialization |
| Validation | Failed/unavailable validation never activates account |
| Identity | Same-client reconnect preserves `_id`; unique provider+hash enforced |
| Ingestion | Poll+webhook replay → one BankTransaction, one Payment max |
| Direction | Missing/unknown direction rejected |
| Idempotency | Keys match unique index; concurrent creates safe |
| Sync | Crash before accept does not skip work; fence blocks stale checkpoint write |
| G3 regression | Tenancy isolation, allocation equality, no cross-tenancy post |
| Webhook | Bad auth rejected; unknown account safe ack |

## 14. Delivery phase exit gates

1. Models/indexes/migrations — preflight + recovery plan  
2. Connection-scoped credentials — dual isolation tests  
3. Registry contract — fail closed for unimplemented  
4. Co-op adapter — only verified behaviours enabled  
5. Shared ingestion — replay tests  
6. Checkpoints/recovery — crash and fence tests  
7. Webhook shared path — same pipeline assertions  
8. G3 regression — suite green on disposable RS  
9. API/OpenAPI — contract parity; frontend external  
10. Production readiness — drills, runbooks, alerts  

## 15. Adversarial notes (locked answers)

| Question | Locked answer |
|----------|----------------|
| Need BankConnection? | Yes — credentials/auth lifecycle are not per-account alone |
| Multiple connections per client/provider? | Yes |
| Secrets in Mongo? | Yes, in a separate `BankCredential` collection as AES-256-GCM envelopes; never plaintext. Key custody is independent. |
| Fail closed validation? | Yes |
| Change transaction unique index now? | No — blocked pending provider evidence |
| Default unknown direction to CREDIT? | No — reject |
| BankSyncRun collections? | No by default |
| Queue framework? | No by default |
| Cross-client account move? | Not authorized as ordinary reconnect |

### Residual risks

- Ambiguous legacy BankAccounts without connection mapping.  
- Basic webhook secret weaker than signature-based designs.  
- Unverified polled schema.  
- Operators enabling capabilities before verification gates pass.

## 16. Document control

Aligned with `PRD.md` and `architecture-summary.md` at architecture lock. Update all three together when HEAD or verification evidence changes.

## Runtime provider readiness and lab policy (verified 2026-11-12)

This section records the effective G4 runtime policy. Earlier sections describing the original G3 implementation are historical source analysis, not the current provider authorization rules.

### Registry semantics

- `adapterPresent`: a provider module is registered.
- `implemented`: the provider adapter code path is implemented.
- `operationalReady`: the provider/capability has enough verified contract and operational evidence for customer traffic.

Current registry state:

| Provider | Adapter present | Implemented | Operational ready |
|---|---:|---:|---:|
| COOP | Yes | Yes | No |
| KCB | Yes | No | No |
| EQUITY | Yes | No | No |
| NCBA | Yes | No | No |

No provider is currently advertised as operational.

### COOP lab authorization

`COOP_BANK_LAB_MODE=1` is an explicit non-production exception used by connection creation, account linking and the COOP FullStatement sync path. It is not a readiness flag and must not be used to mark COOP operational.

The exception is rejected when `NODE_ENV=production`. Production deployments must set `NODE_ENV=production`; absence of that setting is not a valid production configuration.

The webhook has its separate `COOP_WEBHOOK_LAB_OVERRIDE=1` flag. That override is also rejected in production. Without capability readiness or the non-production override, the route remains closed.

### Synchronization entitlement semantics

COOP's supported sync strategy is the FullStatement date-window strategy. The account `statement` entitlement authorizes that strategy; `poll` is not required when `statement` is true. The AccountTransactions list-polling path remains disabled because its item schema is not verified.

The orchestration layer checks entitlement before acquiring the sync lease and revalidates it during the run. A statement entitlement must not be interpreted as authorization for an unverified list-polling strategy.

### Callback credential scope

The current contract evidence supports a platform/application-level Co-op INS Basic endpoint credential (`COOP_INS_BASIC_SECRET`). It does not establish a per-customer callback credential contract. The implementation therefore does not invent per-connection INS secrets. This remains an explicit provider-contract limitation.

### Verification boundary

Local unit, HTTP integration and Mongo concurrency results are recorded in `docs/G4_FINAL_IMPLEMENTATION_REVIEW.md`. They prove the tested local application behavior, not Co-op sandbox verification, provider certification, production key-management readiness or successful deployment migrations.
## Co-op Connect 2.0.0 — provider boundary and cross-layer invariants

### Credential and token boundary
- Tycoon `BankConnection.clientId` identifies the owning Client; Co-op CK/SK identify the OAuth application. They are separate identifiers.
- Accept strict provider-specific `consumerKey`/`consumerSecret` input. Secret material remains in the existing encrypted connection-scoped path with `credentialsRef`, owner and monotonic `credentialVersion`.
- Normal onboarding uses Co-op's documented CK/SK-only `client_credentials` token request. Grant type, scope and token endpoint are provider configuration and may vary by resource; never request scope from the customer form or guess a scope.
- Coordinate tokens beyond the lifetime of a reconstructed adapter instance. Cache key must isolate connection ID, credential version, grant, scope and token endpoint. Concurrent refresh must be single-flight. Rotation must not allow an old in-flight token to overwrite/promote a new version. Do not assume missing expiry or refresh support.

### Resource transport and contract
- Token URL and resource URLs are independent configuration. FullStatement's versioned sandbox server is not a reason to assume all other resources share that host; production URLs remain unverified.
- Use the documented versioned Account Validation, AccountTransactions and MiniStatement routes and the separate FullStatement OpenAPI route. Keep Balance disabled until its exact resource contract is proven.
- Resource-specific account schemas must preserve the supplied conflict between 11-digit Account Validation examples and the 14-character FullStatement schema. No global one-size-fits-all length is justified.
- Account Validation maps MessageCode 0 to valid and -1 to invalid. Unknown codes and transport/auth errors are not valid account responses.
- FullStatement adapter returns canonical normalized items from its own mapper. Scheduled and manual imports use the same mapping; do not remap in one caller only. Keep AccountTransactions polling disabled until stable transaction identity and endpoint semantics are confirmed.

### Authorization and state
- Parent BankConnection is required for every child BankAccount operation. Verify existence, client ownership, provider match and active state at operation time. Child connectionStatus/entitlement fields cannot override an inactive or missing parent.
- Effective operation permission is the intersection of parent active state, account validation, explicit account entitlement, provider capability contract, environment lab policy and provider readiness. Unknown means denied.
- FullStatement sync/manual import require statement entitlement. AccountTransactions polling requires poll entitlement only if later enabled. No poll-or-statement fallback.
- Manual statement import applies the same operational/lab gate as scheduled sync, then rechecks account association, parent state and credential version after provider retrieval immediately before ingestion.
- Callback ingestion verifies the parent connection and effective webhook capability before normalization/ingestion. INS Basic is application-level inbound configuration, not an outbound per-customer secret. Scrub it before logging or quarantine.

### Lifecycle and G3 preservation
- A create response may be HTTP 201 while connection status is failed. The API represents resource creation; caller must inspect status.
- Reauthorization remains staged: write next version, authenticate it, CAS-promote only when the original connection version/state is unchanged; on failure retain the old active version and discard staged secret. Return safe typed categories.
- Preserve lease/fencing on scheduled sync and add equivalent stale-result prevention to manual import/callback ingestion.
- Provider mapping does not own rent allocation. Do not bypass G3 tenancy identity, reconciliation, transaction claims, audit or ledger posting rules.

The full requirement register and challenge checklist live in `docs/provider-contracts/COOP_CONNECT_IMPLEMENTATION_TRACEABILITY.md`. That document is the implementation/test traceability source for this change.
