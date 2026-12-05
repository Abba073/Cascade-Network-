import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  build: {
    // @stellar/stellar-sdk is a Node-only dependency (Soroban RPC, XDR,
    // crypto) used server-side by the SDK. The portal never calls it
    // directly, so exclude it from the browser bundle entirely.
    rollupOptions: {
      external: ['@stellar/stellar-sdk'],
    },
    // suppress the large-chunk warning (stellar-sdk pulls ~1MB of XDR)
    chunkSizeWarningLimit: 1500,
  },
})
