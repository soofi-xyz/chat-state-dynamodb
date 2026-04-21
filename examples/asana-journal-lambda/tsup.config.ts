import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    handler: "src/handler.ts",
  },
  outDir: "dist",
  format: ["esm"],
  target: "node24",
  bundle: true,
  platform: "node",
  sourcemap: true,
  clean: true,
  dts: false,
  noExternal: [/.*/],
  external: [
    "@aws-sdk/client-dynamodb",
    "@aws-sdk/lib-dynamodb",
    "@aws-sdk/client-secrets-manager",
  ],
  outExtension: () => ({ js: ".mjs" }),
});
