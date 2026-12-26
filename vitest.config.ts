import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": path.resolve(__dirname, "tests/helpers/cloudflare-workers-shim.ts"),
    },
  },
  test: {
    environment: "node",
  },
});
