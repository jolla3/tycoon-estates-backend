# G4 Architecture Summary: Agent Context and Execution Rules

## Tycoon V2 — current agent context entry point (2026-12-17)

**Read this first for V2 work; full detail in `PRD.md` and `architecture.md` V2 sections (authoritative over older sections where they extend scope). Older G4/G5 invariants below remain locked.**

**Implementation status (2026-12-19):** Backend Batches 0–3 are implemented in the uncommitted workspace (not committed/deployed/migrated). V2 migration `scripts/migrations/20261218_v2_billing_indexes.js` is dry-run by default and unexecuted; V2 financial writers fail closed until indexes align. Unresolved business decisions remain isolated defaults. Frontend status is documented in the frontend repo. **Workspace/Money In/diagnostics extension (implemented):** estate workspace (`GET /estates/:id/workspace`), extended house/tenant detail payloads (occupancy/state, configs, tenancies, charges/readings/statements/adjustments/utility summaries/payment allocations), and Money In list summary/breakdown/search/sort/filter/reconciliation support in the canonical payments read model; V2 index misalignment maps to HTTP 503 `V2_BILLING_INDEXES_UNAVAILABLE` with read-only preflight guidance (`scripts/diagnostics/v2IndexPreflight.js`). **Reporting extension:** `/reports/dashboard` and `/reports/management` provide estate-scoped (`clientContext` from `req.query.estateId`) period dashboards with backend-computed previous-period comparisons, six-period trend, deterministic operational insights (`arrears`, `pending_readings`, `unmatched_bank`, `failed_sms`, `vacant_houses`, `unclassified_houses`), operations/portfolio/tenancy movements/recent activity, and period-scoped `/reports/sms` and `/reports/payments`; comparisons return explicit `available: false` reasons when undefined (no previous-period charges, no historical arrears/occupancy snapshots); missing data stays null/not available, never zero; WATER m³ and ELECTRICITY kWh are always separate.

- **Baselines:** backend `a05b898`, frontend `ebf912e`. Backend owns auth/authorization, entitlement (`Client.isActive && Subscription.products` via `entitlement.service.js` / `requireProduct`), `clientContext` estate scope, financial engine, calculations, statements/adjustments/readings, provider integrations, SMS lifecycle and canonical report sources. Frontend owns presentation/navigation/typed API consumption only.
- **Product V2:** rent+utilities one billable tenant account; fixed/metered/manual utility methods; readings scoped to `{houseId, utilityType, tenancyId, period}` (NO physical meter registry); effective-dated estate `UtilityRate`; explicit immutable `ChargeAdjustment` (no negative RentCharge); explicit immutable `BillingStatement` revisions; statement-based SMS with preferences; Reports V2; capability-aware Banking/M-PESA UI/API; unified Money In. Four batches: B0 foundations, B1 statements/adjustments/fixed+manual/SMS/Money In, B2 metered readings/rates/reports, B3 ops/reports/platform.
- **Financial rules (do not change):** integer cents; reading scale 1000; rate stored integer milli-cents/unit (scale 1000); `roundHalfUp(BigInt(consumptionMilli)*BigInt(rateMilliCents)/1_000_000n)`, BigInt overflow reject, zero-cent = no charge line; snapshots on `RentCharge`/statement; `amountDueCents` immutable; `RentCharge` identity/index/readiness untouched; projections become `netDue = amountDueCents + adjustmentCents`; adjustment credit excess uses `TenantCreditMovement.ADJUSTMENT` + existing settlement; cash reports exclude adjustments; due-day Nairobi window eligibility, late joiner next cycle, no proration; enforce one billable tenancy per house+period (same-day handover default outgoing owns period, pending owner sign-off).
- **Reading/rate/statement models:** `UtilityReading`, `UtilityRate`, `ChargeAdjustment`, `BillingStatement` as detailed in architecture V2 §2; additive fields on `RentCharge`, `HouseBillingConfig`/`HouseTypePlanVersion`, `Ledger.referenceType` (+`ChargeAdjustment`), `Estate.billingSmsMode`, `SmsMessage.statementId/statementRevision/templateVersion`. New collections require migration + readiness gates; no `RentCharge` index migration.
- **Batch 0 release-blocking backend gates:** Daraja callback authentication or safe closure; strict CSRF header/cookie double-submit on mutations; session regeneration on login; account-scoped auth throttling (bounded state); `/ready` includes financial index readiness + session store; gate `/api-docs` in production; production config fail-fast (no localhost default); `start: node src/server.js`; staff/bank scope checks (connection list/get/estateFilter, account connect estateId scope); CI + honest test triage; audit gate. Preserve G4/G5 invariants and existing safeguards.
- **API/contracts implemented (backend):** readings `/houses/:houseId/readings`, approve/correct; `/utility-rates`; manual utility charges; `/billing/utilities/preview|finalize`; `/charges/:id/adjustments`; `/tenants/:id/statements`, `/statements/:id`; `/notification-settings`; extended `/sms/preview` + statement send; `/reports/dashboard`, `/reports/management` (extended dashboard/management with comparisons/trend/insights/operations/tenancyMovements/recentActivity/enriched recentPayments/portfolio/houses/status/bank/SMS), `/reports/utilities`, `/reports/payments?period=&limit=`, `/reports/sms?period=`, gated `/reports/mpesa`, gated `/reports/banking`; workspace reads `GET /estates/:id/workspace`, extended `GET /houses/:id` and `GET /tenants/:id`; enhanced `GET /payments` (summary/breakdowns/search/sort/allocation/reconciliation/period); HTTP 503 `V2_BILLING_INDEXES_UNAVAILABLE` diagnostics with read-only preflight script. All reads honor estate scope via `clientContext`; existing endpoints remain backward compatible/additive.
- **SMS:** statement-driven queue (manual default `Estate.billingSmsMode`), template v3, preview segments/statement identity, no invented cost, stale-processing reclaim, delivery metrics, SMS independent of billing commit.
- **Unresolved business decisions** (do not invent): utility due date; same-day handover ownership/time; rate scope; vacant-house liability; STAFF reading capture; new-house baseline/closing waiver; rate correction after issue; tenant SMS opt-out; manual fallback policy; export rules; waiver reason/approver; finalisation trigger; sub-cent remainder carry. Isolate reversible defaults only.
- **Execution rules:** read V2 docs before coding; preserve working infrastructure/dependencies; no migrations against unsafe/non-test DB; no env edits unless needed; never delete unrelated work; no commits/pushes/merges/deploys without approval; report test commands/results honestly. Update docs when implementation changes actual state.

**Status:** Architecture locked for implementation. Documentation is the implementation contract.  
**Repository:** `jolla3/tycoon-estates-backend`  
**Verified GitHub `main` HEAD (rechecked):** `e0b49c2f122be7ae3ed14eaba9eecfeacee7ce13` (`v2.0.3`, 2026-11-10 20:14:31 +0300)  
**Workspace baseline:** Matches HEAD `src/`, `tests/`, `scripts/`, `package.json`, `package-lock.json` (diff clean).  
**Historical G3 reference:** `1c93f0ed71ca45620ddc238f98fd6391b5a1f054` (`v2.0.1`)  
**Full requirements:** `PRD.md`  
**Detailed design:** `architecture.md`  
**Source crosswalk:** `SOURCE_CROSSWALK.md`

## 1. Product and scope

G4 builds a **provider-neutral, multi-client** bank integration foundation:

- `BankConnection` owns connection identity, credential **references**, auth lifecycle, and connection health.
- `BankAccount` owns physical account identity, client/estate association, and current connection link.
- Co-op is the first operational adapter only.
- Polling and webhooks share one normalized ingestion path into **existing G3** reconciliation and `accountingPosting`.

**NON-GOAL:** G5 Daraja/M-PESA. **NON-GOAL:** second Ledger/Payment engine. **NON-GOAL:** implementing KCB/EQUITY/NCBA in G4.

## 2. GitHub is the source of truth — mandatory

1. Fetch latest GitHub `main` before every implementation session; record HEAD SHA.
2. Diff against this document’s verified SHA; re-read changed banking/G3 callers.
3. Never destructive-reset local work to force-match GitHub.
4. If HEAD advances, stop and report impact before coding on a stale baseline.

## 3. Verified current source snapshot (`e0b49c2`)

| Fact | Path |
|------|------|
| No BankConnection model | — |
| BankAccount unique `{provider, accountNumberHash}` | `src/models/BankAccount.js` |
| BankTransaction unique `{provider, providerTransactionId}` | `src/models/BankTransaction.js` |
| Global `COOP_*` env credentials; in-process token on provider singleton | `environment.js`, `coop.auth.js`, `bank.factory.js` |
| Validation failure can still set `connected` | `bank.service.js` `connectAccount` |
| `withIdempotency` keys on `providerTransactionId` only (weaker than unique index) | `idempotency.js`, callers |
| Webhook and sync duplicate persist+reconcile loops | `webhook.routes.js`, `bank.service.js` |
| `lastSyncedAt` only; claim fields on BankTransaction unused | models + bank path |
| G3 tenancy posting via reconciliation → accountingPosting | **PRESERVE** |

## 4. Locked architecture invariants (do not reopen)

### Connection and ownership
- One BankConnection → exactly one client + one provider.
- Multiple independent connections per client/provider **are supported**.
- One connection may authorize multiple BankAccounts.
- One BankAccount = one physical bank account; **cannot** be registered to two Tycoon clients at once.
- Global unique physical identity remains `{provider, accountNumberHash}` unless a separately approved migration says otherwise.
- Same-client reconnect of the same physical account **reuses** the existing BankAccount `_id`.
- Estate reassignment is explicit and audited; historical transactions keep original ownership context.
- Cross-client transfer is **not** ordinary reconnect and is **not** authorized by G4.

### Account activation and direction
- Failed or unavailable account validation **cannot** activate an account.
- Transaction direction must be explicit and validated; never default unknown direction to `CREDIT`.

### Credentials and authorization
- Customer bank API credentials are **connection-scoped**.
- **No** customer-specific global env credential fallback.
- Store customer credentials as AES-256-GCM encrypted envelopes in MongoDB `BankCredential`; `BankConnection.credentialsRef` equals `BankCredential._id`, with owner/provider/version binding. Never store plaintext.
- Redis is temporary infrastructure only, never credential storage or a plaintext credential cache.
- Legacy Redis migration uses exact-reference `GET`, separate `LEGACY_*` source keys, create-only Mongo import, exact version matching and read-back verification. No automatic Redis deletion.
- Token state isolated by connection **and credential version**.
- Provider instances **must not** share customer auth state via a provider-name singleton.

### Providers
- Identifiers preserved: `COOP`, `KCB`, `EQUITY`, `NCBA`.
- Only COOP implemented in G4; do not advertise others as operational.
- Provider-specific behaviour stays inside adapters.

### Transactions and G3
- One shared ingestion pipeline for poll + webhook.
- Transaction **direction must be explicit and validated**; never default unknown direction to `CREDIT`.
- Preserve current transaction unique index until provider ID guarantees justify change.
- Idempotency lookup **must match** the unique index key shape.
- G3 reconciliation + accountingPosting = sole financial authority.

### Synchronization
- Checkpoints advance only after retrieved transactions are **durably accepted**.
- Reconciliation failure remains observable/retryable independent of ingestion durability.
- Scheduled and manual sync share account-level coordination.
- Fencing / conditional writes prevent stale workers from overwriting newer checkpoints.

### Provider verification
- Do not invent Co-op auth, token TTL, transaction-ID guarantees, poll schemas, callback signatures, or retries.
- Unverified contracts stay **BLOCKED BY VERIFICATION**.
- Do not invent cryptographic signature schemes the provider does not document.

## 5. Engineering agent execution constraints

- Read PRD, architecture, this summary, and SOURCE_CROSSWALK before coding.
- Recheck GitHub HEAD; record SHA.
- Change application code only inside `g4/` until a merge strategy is approved.
- No model/index/endpoint/dependency without a requirement ID.
- No parallel finance engine.
- Versioned migrations with dry-run/preflight only.
- Report actual test commands and outcomes; mark NOT RUN / SKIPPED honestly.

## 6. Mandatory delivery order

1. Models, indexes, safe migrations  
2. Connection-scoped credentials / auth isolation  
3. Provider registry / adapter contract  
4. Co-op adapter (verified contracts only)  
5. Shared ingestion / idempotency  
6. Account-scoped sync, checkpoints, recovery  
7. Webhook through shared pipeline  
8. G3 reconciliation regression  
9. API contract / frontend boundary  
10. Monitoring / production readiness  

G3 regression applies in every phase that touches financial or bank persistence paths.

## 7. Rejected over-engineering

DB-managed provider catalog · automatic BankSyncRun collections without evidence · second ledger · invented webhook crypto · exposing unimplemented banks · retail banking login as API credentials · frontend repo assumptions inside this backend.

## 8. Completion rule

Documentation lock ≠ implementation complete. Each phase needs exit evidence. G4 is complete only when phases 1–10 meet acceptance criteria with real tests and verification gates closed or explicitly waived by the owner.

## Current provider gates and verified G4 behavior

- COOP adapter code is implemented, but overall provider `operationalReady` remains false. KCB/EQUITY/NCBA remain disabled. No provider is currently production-operational.
- `COOP_BANK_LAB_MODE=1` permits COOP connection creation, account linking and FullStatement sync only outside production. It does not alter readiness.
- `COOP_WEBHOOK_LAB_OVERRIDE=1` permits controlled webhook lab exposure only outside production. Production overrides are rejected.
- COOP FullStatement sync accepts `statement` entitlement; the unverified AccountTransactions polling path remains disabled. Entitlements are checked again during the run.
- Inbound INS Basic remains platform/application-level according to current contract evidence, not per-connection.
- Local regression, HTTP integration and Mongo concurrency evidence is recorded in the final implementation review. None of it substitutes for provider sandbox verification.
## 10. Co-op Connect 2.0.0 implementation gate

The normal Co-op onboarding boundary is CK/SK only, stored via the existing connection-scoped encrypted secret path. Tycoon `BankConnection.clientId` remains the owner ID. Use the documented CK/SK-only `client_credentials` flow for ordinary onboarding; resource-specific grant/scope and token URL are trusted configuration and remain subject to sandbox confirmation.

FullStatement must use its documented endpoint and canonical mapper for both scheduled and manual ingestion. AccountTransactions polling, Balance and production webhook remain disabled pending evidence. FullStatement sync/import require `statement === true`; polling, if later verified, requires `poll === true`.

Every account operation requires a current active parent BankConnection owned by the same Client/provider. Recheck parent and credential version after provider calls before ingestion. Apply readiness/lab policy equally to manual and scheduled imports. Keep callback Basic separate and redact it before log/quarantine persistence.

Preserve secret owner/version checks, staged CAS reauthorization, sync lease/fence, idempotency and G3 ledger boundaries. The full cross-layer source matrix, design challenge and test gates are in `docs/provider-contracts/COOP_CONNECT_IMPLEMENTATION_TRACEABILITY.md`. This is a plan, not an implementation or sandbox-readiness claim.
