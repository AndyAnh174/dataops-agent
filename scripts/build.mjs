import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const outputDirectory = fileURLToPath(new URL("../dist", import.meta.url));

await rm(outputDirectory, { recursive: true, force: true });
await build({
  absWorkingDir: projectRoot,
  bundle: true,
  entryPoints: ["src/index.ts"],
  format: "cjs",
  legalComments: "external",
  minify: true,
  outfile: "dist/index.js",
  platform: "node",
  sourcemap: true,
  sourcesContent: false,
  target: "node24",
});
