/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SDK_ENDPOINT?: string
  readonly VITE_STELLAR_NETWORK?: 'testnet' | 'mainnet'
  readonly VITE_CONDITIONAL_PAYMENT_CONTRACT_ID?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
