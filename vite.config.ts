import { cloudflare } from '@cloudflare/vite-plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://developers.cloudflare.com/workers/vite-plugin/tutorial/
export default defineConfig({
  plugins: [react(), cloudflare()],
})
