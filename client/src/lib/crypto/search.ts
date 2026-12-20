/**
 * Blind search index.
 *
 * The server stores (page_id, token_hash) pairs and answers queries by exact
 * hash match. It never sees a word of the note and never sees the query — but
 * the lookup still happens server-side on an index, so the client does not have
 * to download the corpus.
 *
 * WHAT THIS LEAKS, stated plainly because the product claim depends on it:
 *
 *   - Hashing is deterministic, so the server sees which hashes are frequent.
 *     Compared against a language's known word frequencies, some common terms
 *     can be guessed. This is inherent to any scheme that lets a server match
 *     without decrypting.
 *   - Repeated queries are linkable to each other and to the pages they hit.
 *   - The number of distinct tokens in a page is visible, which correlates with
 *     its length.
 *
 * What it does NOT leak: the key is per-vault, so hashes cannot be correlated
 * across accounts, and no amount of index inspection reconstructs a note's text.
 *
 * "Zero knowledge" is the wrong words for this. Do not use them.
 */
import { fromBase64, toBase64, utf8 } from './envelope';
import type { Bytes } from './envelope';

/** Truncation length for a token hash, in bytes. */
const HASH_BYTES = 16;

/** Ceiling on distinct tokens indexed per page. */
const MAX_TOKENS_PER_PAGE = 2000;

/** Shortest latin token worth indexing. */
const MIN_TOKEN_LENGTH = 2;

/** CJK ranges: Hangul, Hiragana, Katakana, CJK ideographs. */
const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯]/;

/**
 * Derives the search key from the vault key.
 *
 * Derived rather than independent so a password change leaves it alone: the
 * vault key survives a re-wrap, so the whole index stays valid. An independent
 * key would have to be re-wrapped too, and any mistake there silently orphans
 * every indexed page.
 *
 * @param vaultKey The unlocked vault key.
 * @return An HMAC key used only for index tokens.
 */
export async function deriveSearchKey(vaultKey: CryptoKey): Promise<CryptoKey> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', vaultKey));
  const hkdfInput = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      // Domain separation: this key must never coincide with anything else
      // derived from the same vault key.
      info: utf8('quilt-search-index-v1'),
      salt: new Uint8Array(0),
    },
    hkdfInput,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  );
}

/**
 * Splits text into the terms that get indexed.
 *
 * Two strategies, because one does not fit both scripts:
 *
 *   - Space-delimited scripts: whole words. A word is a meaningful unit, and
 *     indexing whole words leaks less than indexing fragments of them.
 *   - CJK: character bigrams. Korean and Japanese do not put spaces between
 *     meaningful units, so whole-"word" indexing would only ever match a whole
 *     phrase typed identically. Bigrams are what make 검색 find 검색어.
 *
 * Bigrams leak more than words — there are far fewer distinct bigrams, so the
 * frequency signal is stronger. That is the price of Korean search working at
 * all, and it is a deliberate trade rather than an oversight.
 *
 * @param text Plaintext to tokenize.
 * @return Distinct lowercase terms, capped.
 */
export function tokenize(text: string): string[] {
  if (!text) return [];

  // NFKC first: otherwise decomposed Hangul and composed Hangul hash
  // differently and a note typed on one platform is unfindable from another.
  const normalized = text.normalize('NFKC').toLowerCase();

  const terms = new Set<string>();
  // Split on anything that is not a letter, digit or CJK character.
  const runs = normalized.split(/[^\p{L}\p{N}]+/u);

  for (const run of runs) {
    if (!run) continue;

    if (CJK.test(run)) {
      // Index the run itself when short, plus every bigram.
      if (run.length <= 4) terms.add(run);
      for (let i = 0; i + 2 <= run.length; i++) {
        terms.add(run.slice(i, i + 2));
        if (terms.size >= MAX_TOKENS_PER_PAGE) return [...terms];
      }
      continue;
    }

    if (run.length >= MIN_TOKEN_LENGTH) {
      terms.add(run);
      if (terms.size >= MAX_TOKENS_PER_PAGE) return [...terms];
    }
  }

  return [...terms];
}

/**
 * Hashes one term into its index token.
 *
 * Truncated to 128 bits: collisions at that width are irrelevant for a personal
 * corpus, and the shorter value keeps the index small.
 *
 * @param searchKey Key from deriveSearchKey.
 * @param term A term from tokenize().
 * @return Base64 token hash.
 */
export async function hashTerm(searchKey: CryptoKey, term: string): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', searchKey, utf8(term)));
  return toBase64(mac.subarray(0, HASH_BYTES));
}

/**
 * Builds the index entries for a page.
 *
 * Called on every save, replacing the page's previous entries wholesale —
 * updating in place would leave tokens behind for text the user deleted, which
 * is both wrong and a leak.
 *
 * @param searchKey Key from deriveSearchKey.
 * @param texts Plaintext fragments to index, typically title and body.
 * @return Base64 token hashes, distinct.
 */
export async function buildIndex(searchKey: CryptoKey, texts: string[]): Promise<string[]> {
  const terms = new Set<string>();
  for (const text of texts) {
    for (const term of tokenize(text)) {
      terms.add(term);
      if (terms.size >= MAX_TOKENS_PER_PAGE) break;
    }
  }
  return Promise.all([...terms].map((term) => hashTerm(searchKey, term)));
}

/**
 * Turns a user's query into the hashes to ask the server for.
 *
 * @param searchKey Key from deriveSearchKey.
 * @param query What the user typed.
 * @return Base64 token hashes to match against the index.
 */
export async function buildQuery(searchKey: CryptoKey, query: string): Promise<string[]> {
  return Promise.all(tokenize(query).map((term) => hashTerm(searchKey, term)));
}

/**
 * Reads a token hash back into bytes, for a server that stores BLOBs.
 *
 * @param token Base64 token hash.
 * @return The raw 16 bytes.
 */
export function tokenBytes(token: string): Bytes {
  return fromBase64(token);
}
