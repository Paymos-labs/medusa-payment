import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "providers/paymos/index": "src/providers/paymos/index.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: false,
  target: "node20",
  external: ["@medusajs/framework", "@medusajs/framework/utils", "@medusajs/framework/types"],
});
