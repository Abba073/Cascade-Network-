/**
 * Example KYC hook plugin — reference implementation of a `pre-disbursement`
 * compliance check (Wave task: example KYC hook plugin).
 *
 * Calls a configurable KYC provider endpoint with the receiver's wallet ID
 * and blocks the payment when the provider rejects the receiver.
 *
 * Usage:
 * ```ts
 * const sdk = new DisburseSDK({ sdpEndpoint: '...' })
 * sdk.hooks.register(createKycHook({
 *   providerUrl: 'https://kyc.myorg.com/check',
 *   apiKey: process.env.KYC_API_KEY!,
 * }))
 * ```
 */
import type { Hook } from '../hooks/types'

export interface KycHookOptions {
  /** Endpoint that decides whether a wallet is approved. */
  providerUrl: string
  /** Bearer token for the provider. */
  apiKey: string
  /** Hook ordering — compliance checks run before everything else. */
  order?: number
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch
  /** Skip the check for allow-listed wallets (e.g. internal test accounts). */
  allowList?: Set<string>
}

export function createKycHook(options: KycHookOptions): Hook {
  const doFetch = options.fetchImpl ?? fetch
  return {
    event: 'pre-disbursement',
    name: 'kyc-check',
    order: options.order ?? 10, // compliance first
    handler: async ctx => {
      if (options.allowList?.has(ctx.receiverWalletId)) return

      const res = await doFetch(options.providerUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify({ walletId: ctx.receiverWalletId }),
      })

      if (!res.ok) {
        // Fail closed: an unreachable KYC provider blocks the payment.
        throw new Error(
          `kyc-check: provider unreachable (${res.status}) for ${ctx.receiverWalletId}`,
        )
      }

      const verdict = (await res.json()) as { approved?: boolean; reason?: string }
      if (!verdict.approved) {
        throw new Error(
          `kyc-check: receiver ${ctx.receiverWalletId} not approved (${verdict.reason ?? 'no reason given'})`,
        )
      }
    },
  }
}
