import { defineConfig } from "vitest/config";

export default defineConfig({
  // Relative URLs, so the same build works at a GitHub Pages project path (/<repo>/) or at a domain root.
  base: "./",
  // The engine runs in a module worker; "es" lets it load each OCPP version's schemas as a separate chunk.
  worker: { format: "es" },
  build: { target: "es2022" },
  test: { environment: "node", testTimeout: 20_000 },
});
