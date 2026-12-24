import { defineConfig } from "vitest/config";

/**
 * The whole api suite in one command.
 *
 * What used to make that impossible is in `test/harness.ts`, not here: every test
 * started its own wasm Postgres and ran the fifty migrations again, so a file with
 * five tests paid that cost five times. The harness now keeps one cluster per
 * process and resets it between tests, which took the suite from about fifteen
 * minutes to about five on one core and to well under two on four.
 *
 * `isolate` stays at its default (true). Turning it off is tempting - it saves the
 * per-file module reload - but this suite has module-level state that assumes a
 * fresh registry per file (`src/google.ts` caches the Google signing keys, for
 * one), and with isolation off `customer-journey` failed nine tests whenever it ran
 * after another file that had signed in. A suite that is green or red depending on
 * file order is worse than a slow one.
 */
export default defineConfig({ test: { testTimeout: 20000 } });
