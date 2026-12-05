import { createKycHook } from '../src/plugins/kyc-hook'

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function ctxFor(walletId = 'GTEST...') {
  return {
    event: 'pre-disbursement' as const,
    receiverWalletId: walletId,
    amountUsdc: 10,
    asset: 'USDC',
  }
}

describe('createKycHook', () => {
  const base = {
    providerUrl: 'https://kyc.test/check',
    apiKey: 'secret',
  }

  it('registers as a pre-disbursement hook named kyc-check', () => {
    const hook = createKycHook(base)
    expect(hook.event).toBe('pre-disbursement')
    expect(hook.name).toBe('kyc-check')
    expect(hook.order).toBe(10)
  })

  it('passes when the provider approves', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ approved: true }))
    const hook = createKycHook({ ...base, fetchImpl })
    await expect(hook.handler(ctxFor())).resolves.toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://kyc.test/check',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('throws when the provider rejects', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(jsonResponse({ approved: false, reason: 'sanctions match' }))
    const hook = createKycHook({ ...base, fetchImpl })
    await expect(hook.handler(ctxFor('GBLOCKED...'))).rejects.toThrow(
      'GBLOCKED... not approved (sanctions match)',
    )
  })

  it('fails closed when the provider is unreachable', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response('', { status: 503 }))
    const hook = createKycHook({ ...base, fetchImpl })
    await expect(hook.handler(ctxFor())).rejects.toThrow('provider unreachable (503)')
  })

  it('skips allow-listed wallets without calling the provider', async () => {
    const fetchImpl = jest.fn()
    const hook = createKycHook({
      ...base,
      fetchImpl,
      allowList: new Set(['GALLOWED...']),
    })
    await expect(hook.handler(ctxFor('GALLOWED...'))).resolves.toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
