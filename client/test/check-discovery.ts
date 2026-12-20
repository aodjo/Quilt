/**
 * check-discovery - Guards against a silently empty test run.
 *
 * `node --test` exits 0 when its glob matches nothing, so a broken pattern turns
 * the whole suite green without running a single assertion. This runs as
 * `pretest` and fails the run if the glob resolves to no files, using the same
 * `fs.globSync` semantics the test runner itself uses.
 */
import { globSync } from 'node:fs';

// ── Configuration ──

/** Must stay identical to the pattern in the `test` script. */
const PATTERN = 'test/**/*.test.ts';

/** Lowest file count considered a healthy suite. */
const MINIMUM_FILES = 1;

// ── Check ──

const files = globSync(PATTERN).sort();

if (files.length < MINIMUM_FILES) {
  console.error(
    `check-discovery: "${PATTERN}" matched no test files - refusing to report success.`,
  );
  process.exit(1);
}

console.error(`check-discovery: ${files.length} test files matched:\n  ${files.join('\n  ')}`);
