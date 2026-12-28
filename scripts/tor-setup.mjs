#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import torSetup from "../cli/src/cli/commands/torSetup.js";

export const { getPlatformTarget, installTorBinaries, parseChecksums } = torSetup;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  torSetup.run(process.argv.slice(2)).catch((error) => {
    console.error("Tor setup failed:", error);
    process.exitCode = 1;
  });
}
