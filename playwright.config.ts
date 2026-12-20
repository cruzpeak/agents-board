import { defineConfig, devices } from '@playwright/test'
import { assertLocalStack, E2E_ORIGIN, E2E_PORT } from './e2e/support/local-stack.ts'

// Local values (see .env.example). Variables already set win over the file.
try {
  process.loadEnvFile('.env.local')
} catch (error) {
  // No .env.local is fine (CI sets the variables itself). Anything else, such as a
  // malformed file, must fail loudly.
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}

// Refuse to start (the web server included) unless everything is local.
assertLocalStack()

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  globalSetup: './e2e/global-setup.ts',
  // One owner, one database: keep the order simple.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // A whole run takes a few minutes. Nothing may hold it for much longer than that: a page that never finishes
  // (a broken `useActionState` identity makes the server render retry forever) once held a run for over 20 minutes.
  globalTimeout: 15 * 60_000,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: E2E_ORIGIN,
    // Traces record every call's arguments and request bodies, including the password.
    trace: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // A production build, as deployed. The build is quick when .next/cache is warm.
  webServer: {
    command: `pnpm build && pnpm exec next start -H 127.0.0.1 -p ${E2E_PORT}`,
    url: `${E2E_ORIGIN}/api/health`,
    // Never reuse a server someone else left on the port.
    reuseExistingServer: false,
    timeout: 300_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
})
