import { defineConfig } from "vitest/config";

// Every source file counts, also the ones no test imports. CI fails below 100%.
export default defineConfig({
  test: {
    // Login checks wait up to 15 s for a signed-in page before they conclude "signed out". Tests use a short wait, same checks.
    env: { SECRET_DESK_LOGIN_CHECK_TIMEOUT_MS: "20" },
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/**/*.d.ts"],
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
});
