/**
 * ts-resolve - Extensionless-specifier resolver for the node:test suite.
 *
 * The editor source is written for Vite's bundler resolution, so its internal
 * imports omit file extensions (`import { createBlock } from './utils'`). Bare
 * Node ESM requires the extension and throws ERR_MODULE_NOT_FOUND, which would
 * make `src/lib/editor/serialization.ts` unimportable from a plain `node --test`
 * run.
 *
 * Rather than edit production source purely to satisfy the test runner, this
 * module registers a synchronous resolve hook (`node:module.registerHooks`,
 * built in to Node 24 — no dependency, no external loader) that retries a failed
 * relative specifier with the extensions Vite would have tried. Resolution is
 * the only thing patched; module evaluation and type stripping are untouched.
 *
 * Wired up via `--import ./test/ts-resolve.ts` in the `test` script.
 */
import { registerHooks } from 'node:module';

// ── Configuration ──

/** Suffixes tried, in order, when a bare relative specifier fails to resolve. */
const CANDIDATE_SUFFIXES = ['.ts', '.tsx', '.js', '/index.ts', '/index.js'];

/** Specifier shapes this hook is allowed to rewrite (never bare package names). */
const RELATIVE = /^\.{1,2}\//;

// ── Hook ──

registerHooks({
  /**
   * Resolves a module specifier, retrying extensionless relative paths.
   *
   * @param specifier - The raw specifier from the importing module
   * @param context - Node's resolution context
   * @param nextResolve - The next resolver in the chain
   * @returns A resolution result
   */
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (
        !(err instanceof Error) ||
        !('code' in err) ||
        err.code !== 'ERR_MODULE_NOT_FOUND' ||
        !RELATIVE.test(specifier)
      )
        throw err;
      for (const suffix of CANDIDATE_SUFFIXES) {
        try {
          return nextResolve(specifier + suffix, context);
        } catch {
          /* try the next candidate */
        }
      }
      throw err;
    }
  },
});
