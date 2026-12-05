/**
 * Lazily construct a DisburseSDK client from the portal's environment.
 * Returns null when the portal runs without a configured SDK endpoint
 * (e.g. local demo mode), so pages can fall back to simulations.
 */
import { DisburseSDK } from '@cascade-network/sdk'
import type { RetriedBatchResult } from '@cascade-network/sdk'

type Sdk = InstanceType<typeof DisburseSDK>


const endpoint = import.meta.env.VITE_SDK_ENDPOINT
const network = (import.meta.env.VITE_STELLAR_NETWORK ?? 'testnet') as 'testnet' | 'mainnet'
const contractId = import.meta.env.VITE_CONDITIONAL_PAYMENT_CONTRACT_ID

let cached: Sdk | null = null

export function getSdk(): Sdk | null {
  if (!endpoint) return null
  cached ??= new DisburseSDK({
    sdpEndpoint: endpoint,
    network,
    conditionalPaymentContractId: contractId,
  })
  return cached
}

/** Runs the batch through the SDK when configured; null signals demo mode. */
export async function disburseBatch(
  payments: Parameters<Sdk['disburseBatchWithRetry']>[0],
): Promise<RetriedBatchResult[] | null> {
  const sdk = getSdk()
  if (!sdk) return null
  return sdk.disburseBatchWithRetry(payments)
}

export const SdkConfigured = Boolean(endpoint)
