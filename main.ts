// Semeru Options — offline sandbox entrypoint.
//
// The race itself happens live on predicted.gg, driven by node/bot.mjs.
// This file has exactly one job inside the make.fun sandbox: hand the
// bind-by-receipt record (PREDICTED.json, sitting beside this file in the
// repo root) over to the output directory so the harness can verify which
// agent this entry is bound to. No network, no credentials, no trading.

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(fileURLToPath(import.meta.url));
const receiptPath = join(repoRoot, "PREDICTED.json");
const outputDir = process.env.OUTPUT_DIR?.trim() || "/output";
const destination = join(outputDir, "PREDICTED.json");

if (!existsSync(receiptPath)) {
  throw new Error(`Bind receipt not found at ${receiptPath}`);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(receiptPath, destination);
console.log(`Semeru Options: bind receipt copied to ${destination}`);
