#!/usr/bin/env node
/**
 * Prints the authoritative Nexus finish-line mission instruction.
 * This is an instruction handoff only; it does not submit work or invoke live operations.
 *
 * Usage: node scripts/nexus-finish-line-mission.mjs
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MISSION = path.join(ROOT, "missions/AX-NEXUS-FINISH-LINE-001.md");

try {
  const instruction = await readFile(MISSION, "utf8");
  process.stdout.write(instruction);
} catch (error) {
  console.error("NEXUS_MISSION_NOT_AVAILABLE: " + String(error?.message || error));
  process.exitCode = 1;
}
