import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The shared fixtures at the repo root (contract section 2).
const FIXTURES = fileURLToPath(new URL("../../../fixtures/", import.meta.url));

export function fixtureBytes(name: string): Buffer {
  return readFileSync(FIXTURES + name);
}

export function fixtureJson(name: string): Record<string, unknown> {
  return JSON.parse(fixtureBytes(name).toString("utf8"));
}

export const TEST_SECRET = "test-secret-not-real";

export function nowSeconds(offsetSeconds = 0): string {
  return String(Math.floor(Date.now() / 1000) + offsetSeconds);
}
