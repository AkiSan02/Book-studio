import { defineConfig } from "@playwright/test";
import fs from "node:fs";

const chromium = "/opt/pw-browsers/chromium";
const port = Number(process.env.E2E_PORT ?? 3210);

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 120_000,
  retries: 0,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "off",
    // Use a pre-installed Chromium when present (CI images may provide one); otherwise Playwright's own browser.
    launchOptions: fs.existsSync(chromium) && !process.env.PW_USE_BUNDLED ? { executablePath: chromium } : {},
  },
  webServer: {
    command: `node -e "require('fs').rmSync('.data/e2e',{recursive:true,force:true});require('fs').rmSync('.data/e2e-storage',{recursive:true,force:true})" && npm run db:migrate && npm run db:seed && npx next start -p ${port}`,
    url: `http://127.0.0.1:${port}/login`,
    timeout: 180_000,
    reuseExistingServer: false,
    env: {
      PGLITE_DIR: ".data/e2e",
      STORAGE_DIR: ".data/e2e-storage",
      APP_ENCRYPTION_KEY: "ZTJlLWtleS1lMmUta2V5LWUyZS1rZXktZTJlLWtleTE=",
      TEST_MODE: "true",
      APP_URL: `http://127.0.0.1:${port}`,
      SEED_OWNER_EMAIL: "owner@example.test",
      SEED_OWNER_PASSWORD: "sample-password-123",
      COOKIE_SECURE: "false",
    },
  },
});
