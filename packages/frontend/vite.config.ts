/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Without VITE_API_URL a build succeeds but every API call goes nowhere.
const requireApiUrl: Plugin = {
  name: 'require-api-url',
  apply: 'build',
  configResolved(config) {
    if (!config.env.VITE_API_URL?.trim()) {
      throw new Error(
        'Missing required build config: VITE_API_URL. Set it in ' +
          'packages/frontend/.env.production (gitignored, so a new clone or ' +
          'git worktree does not have it) or in the environment. See README.md.'
      )
    }
  },
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), requireApiUrl],
  // The dev backend only accepts this origin, so don't drift to another port.
  server: { port: 5173, strictPort: true },
  test: {
    environment: 'jsdom',
    env: { VITE_API_URL: 'https://api.test', VITE_TURNSTILE_SITE_KEY: '' },
  },
})
