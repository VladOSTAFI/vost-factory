import { build } from "esbuild";

await build({
  entryPoints: ["src/vost.ts"],
  outfile: "dist/vost.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  loader: { ".html": "text" },
  logLevel: "warning",
});
