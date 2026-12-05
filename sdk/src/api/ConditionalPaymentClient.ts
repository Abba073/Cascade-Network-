/**
 * ConditionalPaymentClient — SDK for the cascade-network conditional_payment Soroban contract.
 *
 * XDR pattern: method() → buildUnsignedXdr() → caller signs with Freighter → submitSignedXdr()
 * Oracle-confirm calls are signed by the oracle machine keypair (no Freighter needed server-side).
 */
import { xdr, Address, nativeToScVal, scValToNative, SorobanRpc } from '@stellar/stellar-sdk'
import {
  buildUnsignedXdr,
  submitSignedXdr,
  waitForConfirmation,
  NETWORK_CONFIG,
  StellarNetwork,
  XDRResult,
  SubmitResult,
  ScValInput,
} from '../stellar'

const STROOPS_PER_USDC = 10_000_000n
const LEDGERS_PER_DAY  = 17_280

export type PaymentStatus = 'Pending' | 'Released' | 'Refunded' | 'Cancelled'

export interface PaymentRecord {
  id: bigint
  payer: string
  payee: string
  oracle: string
  token: string
  amountUsdc: number
  conditionId: string
  timeoutLedger: number
  status: PaymentStatus
}

export interface DepositParams {
  payer: string
  payee: string
  oracle: string
  /** SAC token contract address the payment is denominated in (e.g. USDC). */
  tokenAddress: string
  amountUsdc: number
  conditionId: string
  timeoutDays: number
}

export interface ConditionalPaymentClientConfig {
  contractId: string
  network: StellarNetwork
  rpcUrl?: string
}

export class ConditionalPaymentClient {
  private config: ConditionalPaymentClientConfig

  constructor(config: ConditionalPaymentClientConfig) {
    this.config = config
  }

  private get rpcUrl(): string {
    return this.config.rpcUrl ?? NETWORK_CONFIG[this.config.network].rpcUrl
  }

  /**
   * Payer deposits funds. Returns unsigned XDR for payer to sign with Freighter.
   *
   * @example
   * const { unsignedXdr } = await client.deposit({ payer, payee, oracle, tokenAddress, amountUsdc: 200, conditionId: 'INV-001', timeoutDays: 14 })
   * const signed = await freighter.signTransaction(unsignedXdr, { network: 'TESTNET' })
   * const { txHash } = await client.submit(signed)
   */
  async deposit(params: DepositParams): Promise<XDRResult> {
    const amountStroops  = BigInt(Math.round(params.amountUsdc * Number(STROOPS_PER_USDC)))
    const timeoutLedgers = params.timeoutDays * LEDGERS_PER_DAY

    return buildUnsignedXdr({
      contractId: this.config.contractId,
      functionName: 'deposit',
      args: [
        { type: 'address', value: params.payer },
        { type: 'address', value: params.payee },
        { type: 'address', value: params.oracle },
        { type: 'address', value: params.tokenAddress },
        { type: 'i128',    value: amountStroops },
        { type: 'string',  value: params.conditionId },
        { type: 'u32',     value: timeoutLedgers },
      ] as ScValInput[],
      network: this.config.network,
      rpcUrl:  this.rpcUrl,
      sourcePublicKey: params.payer,
    })
  }

  /**
   * Oracle confirms the condition — releases funds to payee.
   * Signed by the oracle machine keypair (not the user's Freighter wallet).
   * Returns unsigned XDR for the oracle server to sign with its keypair.
   */
  async confirm(id: bigint, oraclePublicKey: string): Promise<XDRResult> {
    return buildUnsignedXdr({
      contractId: this.config.contractId,
      functionName: 'confirm',
      args: [{ type: 'u64', value: id }] as ScValInput[],
      network: this.config.network,
      rpcUrl:  this.rpcUrl,
      sourcePublicKey: oraclePublicKey,
    })
  }

  /**
   * Cancel before timeout. Only payer can cancel.
   */
  async cancel(id: bigint, payer: string): Promise<XDRResult> {
    return buildUnsignedXdr({
      contractId: this.config.contractId,
      functionName: 'cancel',
      args: [{ type: 'u64', value: id }] as ScValInput[],
      network: this.config.network,
      rpcUrl:  this.rpcUrl,
      sourcePublicKey: payer,
    })
  }

  /**
   * Trigger timeout refund after the timeout_ledger has passed.
   * Anyone can call — no specific auth required.
   */
  async timeoutRefund(id: bigint, caller: string): Promise<XDRResult> {
    return buildUnsignedXdr({
      contractId: this.config.contractId,
      functionName: 'timeout_refund',
      args: [{ type: 'u64', value: id }] as ScValInput[],
      network: this.config.network,
      rpcUrl:  this.rpcUrl,
      sourcePublicKey: caller,
    })
  }

  /** Submit a signed XDR and wait for ledger confirmation. */
  async submit(signedXdr: string): Promise<SubmitResult> {
    const res = await submitSignedXdr(signedXdr, this.config.network, this.rpcUrl)
    if (!res.ok) throw new Error(`Transaction failed: ${res.error}`)
    return waitForConfirmation(res.txHash, this.config.network, this.rpcUrl)
  }

  /**
   * Read payment state from on-chain ledger entries.
   * Loads the persistent `Key::Payment(id)` entry and decodes the
   * ConditionalPayment struct.
   */
  async get(id: bigint): Promise<PaymentRecord> {
    const server = new SorobanRpc.Server(this.rpcUrl)

    // Key::Payment(u64) encodes as an enum variant: vec[symbol, u64].
    const key = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol('Payment'),
      nativeToScVal(id, { type: 'u64' }),
    ])

    const ledgerKey = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(this.config.contractId).toScAddress(),
        key,
        durability: xdr.ContractDataDurability.persistent(),
      }),
    )

    let response: SorobanRpc.Api.GetLedgerEntriesResponse
    try {
      response = await server.getLedgerEntries(ledgerKey)
    } catch (err: unknown) {
      throw new Error(`getLedgerEntries failed for payment ${id}: ${String(err)}`)
    }

    const entry = response.entries?.[0]
    if (!entry) throw new Error(`payment ${id} not found on-chain`)

    const structEntries = entry.val.contractData().val().map() ?? []

    const fields = new Map<string, unknown>()
    for (const kv of structEntries) {
      fields.set(kv.key().sym().toString(), scValToNative(kv.val()))
    }

    const amount = fields.get('amount') as bigint
    const statusVariant = fields.get('status')

    return {
      id,
      payer:    fields.get('payer') as string,
      payee:    fields.get('payee') as string,
      oracle:  fields.get('oracle') as string,
      token:   fields.get('token') as string,
      amountUsdc: Number(amount) / Number(STROOPS_PER_USDC),
      conditionId: fields.get('condition_id') as string,
      timeoutLedger: Number(fields.get('timeout_ledger')),
      status: this.decodeStatus(statusVariant),
    }
  }

  /** Poll every 6 s until payment leaves Pending state. */
  async waitForPaymentResolution(id: bigint, maxWaitMs = 600_000): Promise<PaymentRecord> {
    const start = Date.now()
    while (Date.now() - start < maxWaitMs) {
      const record = await this.get(id)
      if (record.status !== 'Pending') return record
      await new Promise(r => setTimeout(r, 6_000))
    }
    throw new Error(`ConditionalPayment ${id} did not resolve within ${maxWaitMs / 1000}s`)
  }

  /** Map the decoded PaymentStatus enum (a {variant, values} object) to its name. */
  private decodeStatus(decoded: unknown): PaymentStatus {
    if (typeof decoded === 'string') return decoded as PaymentStatus
    const v = (decoded as { variant?: unknown })?.variant
    if (typeof v === 'string') return v as PaymentStatus
    const keys = Object.keys((decoded as Record<string, unknown>) ?? {})
    const named = keys.find(k =>
      ['Pending', 'Released', 'Refunded', 'Cancelled'].includes(k),
    )
    return (named as PaymentStatus) ?? 'Pending'
  }
}
