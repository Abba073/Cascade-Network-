# Cascade Network — Drips Wave 5 Task Backlog

Welcome to the Cascade Network Drips Wave task backlog! Earn points by improving our open disbursement infrastructure.

---

## 🟢 Trivial Tasks (100 Points)

### SD-T01: CSV Export Capabilities for Bulk Disbursements
* **Description:** Add client-side CSV parsing and downloading capabilities to export recent disbursement histories.
* **Complexity:** Trivial (100 pts)
* **Status:** ✅ Done
* **Implementation:** `frontend/src/lib/csv.ts` (RFC-4180 parse/serialise/download helpers), export buttons on the Payments page and the Disburse batch builder, plus real CSV import parsing in the drop zone (replacing the previous fake rows).
* **Files:**
  * `frontend/src/lib/csv.ts`
  * `frontend/src/pages/PaymentsPage.tsx`
  * `frontend/src/pages/DisbursePage.tsx`

---

## 🟡 Medium Tasks (150 Points)

### SD-M01: Disbursements History Performance Charts
* **Description:** Integrate Recharts graphs to visualize total monthly disbursement volumes, successful transactions, and pending batches.
* **Complexity:** Medium (150 pts)
* **Status:** Open 🚀
* **Files to Edit:**
  * `frontend/src/pages/OverviewPage.tsx` (replace CSS bar sparkline)
  * `frontend/src/components/VolumeChart.tsx` (new)
* **Acceptance Criteria:**
  * Renders beautiful responsive area charts with interactive tooltips.

---

## 🔴 High Tasks (200 Points)

### SD-H01: Implement Resilient Batch Retry Hooks
* **Description:** Add auto-retry queues to process failed disbursements on network congestion, utilizing exponential backoff.
* **Complexity:** High (200 pts)
* **Status:** ✅ Done
* **Implementation:** `sdk/src/queue/RetryQueue.ts` — bounded-concurrency queue with exponential backoff, jitter (±25%), caps, an injectable clock, and `PermanentError` so policy (KYC/sanctions) rejections are never retried. Wired into `DisburseSDK.disburseBatchWithRetry()` with per-row `attempts`/`recovered` outcome reporting. Full test suite in `sdk/test/RetryQueue.test.ts`.
* **Acceptance Criteria:**
  * Retries failed transactions up to `maxAttempts` (default 5) with logged, backoff-scheduled retries. ✔

---

## Additional work landed alongside the Wave tasks

* **Contracts hold real funds now** — both `conditional_payment` and `escrow` pull SAC tokens on deposit and transfer them on every terminal state (release/refund/cancel), with 12 unit tests covering balances, timeout, unauthorised-confirm, and dispute flows. Cancel-after-timeout is rejected; `required_approvals` is validated against the eligible approver set.
* **Real stellar-sdk XDR layer** — `sdk/src/stellar.ts` now builds, simulates, assembles, submits, and polls Soroban transactions via `@stellar/stellar-sdk` (no more placeholders), and the leaked mainnet RPC API key was removed in favour of an env-provided RPC URL.
* **On-chain payment reads** — `ConditionalPaymentClient.get()` decodes the live ledger entry via `getLedgerEntries`.
* **Example KYC hook plugin** — `sdk/src/plugins/kyc-hook.ts` with failing-closed semantics and allow-list support (Wave example task).
* **Portal ↔ SDK wiring** — the broken `file:../cascade-network-sdk` dependency now points at `sdk/`, the batch submit path uses `disburseBatchWithRetry` when `VITE_SDK_ENDPOINT` is set, and the portal falls back to a labelled demo mode otherwise.
* **Toolchain** — dual CJS/ESM builds for the SDK, ESLint added to both Node components so the CI lint step runs, `Cargo.lock` committed (pins the `ed25519-dalek` 2.2.0 fix), and the frontend workflow builds the SDK before the portal.
