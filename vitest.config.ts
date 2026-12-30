import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

/** `import page from "./index.html"` gives the file's text, as the esbuild text loader does in the bundle. */
export default defineConfig({
  plugins: [
    {
      name: "html-as-text",
      enforce: "pre",
      load(id) {
        const file = id.split("?")[0]!;
        if (file.endsWith(".html")) return `export default ${JSON.stringify(readFileSync(file, "utf8"))};`;
        return null;
      },
    },
  ],
});
