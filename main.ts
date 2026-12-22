// Harborline Equities entrypoint: validate the bind receipt, then copy
// it byte-for-byte to the output directory. Nothing else is scored.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "PREDICTED.json");
const parsed = JSON.parse(readFileSync(source, "utf8"));
if (!parsed.handle || !parsed.order || !parsed.receipt?.signature) {
  throw new Error("PREDICTED.json is missing handle, order, or signed receipt");
}
const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
mkdirSync(outDir, { recursive: true });
copyFileSync(source, join(outDir, "PREDICTED.json"));
console.log(`PREDICTED.json for ${parsed.handle} copied to ${outDir}`);
