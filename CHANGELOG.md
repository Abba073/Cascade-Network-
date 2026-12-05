# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Consolidated from a 4-repo split (frontend/app, contracts, sdk, docs) into this single monorepo for easier tracking and Drips Wave attachment.
- **Contracts now hold real funds**: `conditional_payment` and `escrow` deposit/release/refund SAC tokens via the token contract client instead of only flipping status enums. `cancel` is rejected after timeout, and `required_approvals` is validated against the eligible approver set.
- **`sdk/src/stellar.ts` replaced stubs with a real `@stellar/stellar-sdk` implementation**: transaction build → simulate → assemble → submit → poll-confirmation, using an RPC URL provided via config (the hardcoded mainnet API key was removed).
- `ConditionalPaymentClient.get()` now reads and decodes the live ledger entry via `getLedgerEntries`.

### Added
- Initial project structure and core implementation
- Community health files (CONTRIBUTING.md, CODE_OF_CONDUCT.md, SECURITY.md)
- GitHub Actions CI/CD pipeline
- Drips Wave task backlog and issue templates
- `sdk/src/queue/RetryQueue.ts` (Wave SD-H01): bounded-concurrency retry queue with exponential backoff, jitter, and `PermanentError` for policy rejections; exposed via `DisburseSDK.disburseBatchWithRetry()`.
- `sdk/src/plugins/kyc-hook.ts`: example `pre-disbursement` KYC hook that fails closed, with allow-list support.
- CSV support (Wave SD-T01): `frontend/src/lib/csv.ts` parse/serialise/download helpers, export buttons on the Payments and Disburse pages, and real CSV import parsing in the batch drop zone.
- Frontend SDK wiring: the portal uses `disburseBatchWithRetry` when `VITE_SDK_ENDPOINT` is set, with a labelled demo-mode fallback.
- Dual CJS/ESM builds for the SDK (`dist` + `dist-esm`), ESLint setup for the sdk and frontend so CI lint steps run, and a locked `ed25519-dalek` 2.2.0 pin for reproducible contract test builds.

### Fixed
- Portal dependency on the SDK: `file:../cascade-network-sdk` (nonexistent) → `file:../sdk`.
- Frontend CI builds the SDK before the portal so the `dist` artifacts exist.
- Pre-existing TypeScript errors in the SDP rails adapter (`unknown` JSON casts).

