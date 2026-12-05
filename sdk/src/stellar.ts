/**
 * shared/stellar.ts
 * Common XDR-building and submission utilities used by all org SDKs.
 * Pattern: build unsigned XDR → return to client → client signs with Freighter → submit.
 *
 * This mirrors the pattern used by Trustless Work and other accepted Stellar Wave repos:
 *   https://docs.trustless-work.com/trustless-work/developer-resources/getting-started
 *
 * All network interaction goes through @stellar/stellar-sdk's Soroban RPC.
 */
import {
  Address,
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  SorobanRpc,
} from '@stellar/stellar-sdk'

export type StellarNetwork = 'mainnet' | 'testnet'

export const NETWORK_CONFIG: Record<StellarNetwork, { rpcUrl: string; passphrase: string }> = {
  testnet: {
    rpcUrl: 'https://soroban-testnet.stellar.org',
    passphrase: Networks.TESTNET,
  },
  mainnet: {
    // Use your own RPC provider (e.g. Validation Cloud, QuickNode) — set via
    // rpcUrl on each call or the client config rather than hardcoding keys here.
    rpcUrl: 'https://rpc.mainnet.stellar.org',
    passphrase: Networks.PUBLIC,
  },
}

export interface InvokeParams {
  contractId: string
  functionName: string
  args: ScValInput[]
  network: StellarNetwork
  rpcUrl?: string
}

/** A loosely-typed argument that toScVal() encodes for Soroban. */
export interface ScValInput {
  type: 'address' | 'i128' | 'u64' | 'u32' | 'string' | 'symbol' | 'bool' | 'vec' | 'map'
  value: unknown
}

export interface XDRResult {
  /** Unsigned transaction XDR — must be signed by the caller's wallet before submitting */
  unsignedXdr: string
  /** The fee charged for simulation */
  simulatedFee: string
  /** Whether simulation succeeded */
  ok: boolean
  error?: string
}

export interface SubmitResult {
  /** Stellar transaction hash */
  txHash: string
  /** Ledger the transaction was included in */
  ledger: number
  /** Whether the transaction succeeded on-chain */
  ok: boolean
  /** Return value from the contract function, if any */
  returnValue?: unknown
  error?: string
}

function serverFor(network: StellarNetwork, rpcUrl?: string): SorobanRpc.Server {
  return new SorobanRpc.Server(rpcUrl ?? NETWORK_CONFIG[network].rpcUrl)
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

/**
 * Build an unsigned InvokeContractOp transaction XDR.
 * The caller is responsible for signing the XDR with their keypair or Freighter
 * before calling submitSignedXdr().
 *
 * The transaction is simulated first; the assembled (footprint-carrying)
 * transaction is returned. Simulation failures surface as ok: false.
 */
export async function buildUnsignedXdr(
  params: InvokeParams & { sourcePublicKey: string },
): Promise<XDRResult> {
  const passphrase = NETWORK_CONFIG[params.network].passphrase
  const server = serverFor(params.network, params.rpcUrl)

  let sourceAccount
  try {
    sourceAccount = await server.getAccount(params.sourcePublicKey)
  } catch (err: unknown) {
    return {
      unsignedXdr: '',
      simulatedFee: '0',
      ok: false,
      error: `failed to load source account ${params.sourcePublicKey}: ${describe(err)}`,
    }
  }

  const contract = new Contract(params.contractId)
  const scValArgs = params.args.map(a => toScVal(a.value, a.type))

  let tx = new TransactionBuilder(sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase: passphrase,
  })
    .addOperation(contract.call(params.functionName, ...scValArgs))
    .setTimeout(300)
    .build()

  let simulation
  try {
    simulation = await server.simulateTransaction(tx)
  } catch (err: unknown) {
    return {
      unsignedXdr: '',
      simulatedFee: '0',
      ok: false,
      error: `simulation failed: ${describe(err)}`,
    }
  }

  if (SorobanRpc.Api.isSimulationError(simulation)) {
    return {
      unsignedXdr: '',
      simulatedFee: '0',
      ok: false,
      error: `simulation error: ${simulation.error}`,
    }
  }

  tx = SorobanRpc.assembleTransaction(tx, simulation).build()

  return {
    unsignedXdr: tx.toXDR(),
    simulatedFee: String(simulation.minResourceFee ?? 0),
    ok: true,
  }
}

/**
 * Submit a signed XDR transaction to the Stellar network.
 * The XDR must have been signed by the appropriate keypair before calling this.
 */
export async function submitSignedXdr(
  signedXdr: string,
  network: StellarNetwork,
  rpcUrl?: string,
): Promise<SubmitResult> {
  const passphrase = NETWORK_CONFIG[network].passphrase
  const server = serverFor(network, rpcUrl)
  const tx = TransactionBuilder.fromXDR(signedXdr, passphrase)

  let response
  try {
    response = await server.sendTransaction(tx)
  } catch (err: unknown) {
    return { txHash: tx.hash().toString('hex'), ledger: 0, ok: false, error: describe(err) }
  }

  if (response.status === 'ERROR') {
    return {
      txHash: response.hash,
      ledger: 0,
      ok: false,
      error: `submission rejected: ${response.errorResult?.toString() ?? 'unknown error'}`,
    }
  }

  return {
    txHash: response.hash,
    ledger: response.latestLedger,
    ok: true,
  }
}

/**
 * Poll until a submitted transaction is confirmed or failed.
 * Polls getTransaction every 2s, backing off up to 60s total.
 */
export async function waitForConfirmation(
  txHash: string,
  network: StellarNetwork,
  rpcUrl?: string,
): Promise<SubmitResult> {
  const server = serverFor(network, rpcUrl)
  const startedAt = Date.now()
  let backoffMs = 2_000

  while (Date.now() - startedAt < 60_000) {
    let response
    try {
      response = await server.getTransaction(txHash)
    } catch (err: unknown) {
      return { txHash, ledger: 0, ok: false, error: describe(err) }
    }

    if (response.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        txHash,
        ledger: response.ledger,
        ok: true,
        returnValue: response.returnValue,
      }
    }
    if (response.status === SorobanRpc.Api.GetTransactionStatus.FAILED) {
      return { txHash, ledger: response.ledger, ok: false, error: 'transaction failed on-chain' }
    }

    await new Promise(r => setTimeout(r, backoffMs))
    backoffMs = Math.min(backoffMs * 2, 10_000)
  }

  return { txHash, ledger: 0, ok: false, error: 'timed out waiting for confirmation' }
}

/**
 * Encode a JavaScript value to a Soroban ScVal for use in contract calls.
 * Handles: address, i128, u64, u32, string, symbol, bool, vec, map.
 */
export function toScVal(
  value: unknown,
  type: ScValInput['type'],
): ReturnType<typeof nativeToScVal> {
  switch (type) {
    case 'address':
      return nativeToScVal(Address.fromString(value as string))
    case 'i128':
      return nativeToScVal(value as bigint | number, { type: 'i128' })
    case 'u64':
      return nativeToScVal(value as bigint | number, { type: 'u64' })
    case 'u32':
      return nativeToScVal(value as bigint | number, { type: 'u32' })
    case 'string':
      return nativeToScVal(value as string, { type: 'string' })
    case 'symbol':
      return nativeToScVal(value as string, { type: 'symbol' })
    case 'bool':
      return nativeToScVal(value as boolean, { type: 'bool' })
    case 'vec':
      return nativeToScVal(value as unknown[], { type: 'vec' })
    case 'map':
      return nativeToScVal(value as Record<string, unknown>, { type: 'map' })
  }
}
