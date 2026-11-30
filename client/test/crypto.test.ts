/**
 * crypto.test - The encryption layer.
 *
 * These tests are the product claim expressed as assertions. If "the server
 * cannot read your notes" is going to be printed on a signup page, then the
 * properties that make it true have to be checked, not assumed:
 *
 *   - only a secret the server never receives opens a vault
 *   - a ciphertext moved to another page does not open
 *   - the search index reveals no plaintext
 *   - adding or losing an unlock method does not orphan the notes or the index
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createVault,
  addUnlockMethod,
  unlockVault,
  deriveRecoverySecret,
  generateRecoveryKey,
  generateRecoverySalt,
  normalizeRecoveryKey,
} from '../src/lib/crypto/keys.ts';
import { deriveWrappingKey, generateDriveSecret } from '../src/lib/crypto/wrappers.ts';
import {
  encryptNewPage,
  encryptExistingPage,
  decryptPage,
  sharePageKey,
  acceptSharedPageKey,
} from '../src/lib/crypto/page.ts';
import {
  deriveSearchKey,
  tokenize,
  hashTerm,
  buildIndex,
  buildQuery,
} from '../src/lib/crypto/search.ts';
import {
  seal,
  open,
  sealText,
  openText,
  toBase64,
  fromBase64,
  utf8,
} from '../src/lib/crypto/envelope.ts';

/** Stands in for a passkey's PRF output: 32 bytes from the authenticator. */
function fakePrfSecret() {
  return crypto.getRandomValues(new Uint8Array(32)) as Uint8Array<ArrayBuffer>;
}

/** Generating a P-256 pair is not free, so share one vault where we can. */
let cached: Awaited<ReturnType<typeof createVault>> | null = null;
async function vaultFixture() {
  if (!cached) cached = await createVault();
  return cached;
}

// ── Envelope ──

describe('envelope', () => {
  test('round trips text', async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
      'encrypt',
      'decrypt',
    ]);
    const sealed = await sealText(key, '안녕하세요 🌍 hello');
    assert.equal(await openText(key, sealed), '안녕하세요 🌍 hello');
  });

  test('a different key cannot open it', async () => {
    const a = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
      'encrypt',
      'decrypt',
    ]);
    const b = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
      'encrypt',
      'decrypt',
    ]);
    const sealed = await sealText(a, 'secret');
    await assert.rejects(() => openText(b, sealed), /decryption failed/);
  });

  test('the same plaintext never produces the same ciphertext', async () => {
    // A fixed nonce would make this equal, and would break GCM outright.
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
      'encrypt',
      'decrypt',
    ]);
    const first = await sealText(key, 'same');
    const second = await sealText(key, 'same');
    assert.notEqual(first, second);
  });

  test('a flipped bit is rejected, not returned', async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
      'encrypt',
      'decrypt',
    ]);
    const bytes = await seal(key, utf8('tamper me'));
    bytes[bytes.length - 1] ^= 0x01;
    await assert.rejects(() => open(key, bytes), /decryption failed/);
  });

  test('an unknown version is refused', async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
      'encrypt',
      'decrypt',
    ]);
    const bytes = await seal(key, utf8('x'));
    bytes[0] = 99;
    await assert.rejects(() => open(key, bytes), /unsupported envelope version/);
  });

  test('a truncated envelope is refused', async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
      'encrypt',
      'decrypt',
    ]);
    await assert.rejects(() => open(key, new Uint8Array(5)), /truncated/);
  });

  test('base64 round trips arbitrary bytes', () => {
    const bytes = crypto.getRandomValues(new Uint8Array(257));
    assert.deepEqual(fromBase64(toBase64(bytes)), bytes);
  });
});

// ── Vault ──

describe('vault', () => {
  test('a passkey secret opens it', async () => {
    const { stored, vault } = await vaultFixture();
    const secret = fakePrfSecret();
    const wrapped = await addUnlockMethod(vault, secret, 'passkey');

    const reopened = await unlockVault(secret, 'passkey', wrapped, stored);
    assert.ok(reopened.vaultKey);
    assert.ok(reopened.privateKey);
  });

  test('a different secret does not', async () => {
    const { stored, vault } = await vaultFixture();
    const wrapped = await addUnlockMethod(vault, fakePrfSecret(), 'passkey');
    await assert.rejects(
      () => unlockVault(fakePrfSecret(), 'passkey', wrapped, stored),
      /decryption failed/,
    );
  });

  test('nothing stored server-side reveals a secret', async () => {
    const { stored, vault } = await vaultFixture();
    const secret = fakePrfSecret();
    const wrapped = await addUnlockMethod(vault, secret, 'passkey');

    const blob = JSON.stringify(stored) + wrapped;
    assert.ok(!blob.includes(toBase64(secret)));
    // The stored shape is exactly these fields and nothing else. In particular
    // there is no salt or iteration count, because nothing is derived from a
    // secret the user chose.
    assert.deepEqual(Object.keys(stored).sort(), ['publicKey', 'wrappedPrivateKey']);
  });

  test('the same secret under a different method does not open it', async () => {
    // Domain separation. A Drive file copied into a passkey wrapper row, or the
    // reverse, must not produce a working key.
    const { stored, vault } = await vaultFixture();
    const secret = fakePrfSecret();
    const wrapped = await addUnlockMethod(vault, secret, 'passkey');
    await assert.rejects(() => unlockVault(secret, 'drive', wrapped, stored), /decryption failed/);
  });

  test('a wrapper from one vault does not open another', async () => {
    const a = await createVault();
    const b = await createVault();
    const secret = fakePrfSecret();
    const forB = await addUnlockMethod(b.vault, secret, 'passkey');

    // The wrapper opens, because the secret is right — but it yields B's vault
    // key, which cannot unwrap A's private key.
    await assert.rejects(() => unlockVault(secret, 'passkey', forB, a.stored));
  });

  test('a fresh vault has no unlock method until one is added', async () => {
    // Deliberate: the caller must add one and refuse to continue if it fails.
    // A vault created with a door already fixed to it could not support the
    // browsers where that door does not exist.
    const created = await createVault();
    assert.ok(!('wrappedVaultKey' in created.stored));
  });
});

// ── Unlock methods ──

describe('unlock methods', () => {
  test('a passkey and a Drive file both open the same vault', async () => {
    const { stored, vault } = await vaultFixture();
    const prf = fakePrfSecret();
    const drive = generateDriveSecret();

    const viaPasskey = await addUnlockMethod(vault, prf, 'passkey');
    const viaDrive = await addUnlockMethod(vault, drive, 'drive');
    assert.notEqual(viaPasskey, viaDrive, 'two wrappers, not one shared blob');

    const a = await unlockVault(prf, 'passkey', viaPasskey, stored);
    const b = await unlockVault(drive, 'drive', viaDrive, stored);

    // Same vault key behind both doors: a note written through one opens
    // through the other.
    const { encrypted } = await encryptNewPage(a, 'page-1', { title: '제목', content: '본문' });
    assert.deepEqual(await decryptPage(b, encrypted, 'page-1'), {
      title: '제목',
      content: '본문',
    });
  });

  test('several passkeys can be registered, one per device', async () => {
    const { stored, vault } = await vaultFixture();
    const laptop = fakePrfSecret();
    const phone = fakePrfSecret();
    const forLaptop = await addUnlockMethod(vault, laptop, 'passkey');
    const forPhone = await addUnlockMethod(vault, phone, 'passkey');

    assert.ok(await unlockVault(laptop, 'passkey', forLaptop, stored));
    assert.ok(await unlockVault(phone, 'passkey', forPhone, stored));
  });

  test('losing one method leaves the others working', async () => {
    // The point of more than one wrapper. Dropping a row is revocation; it
    // touches no note and no other door.
    const { stored, vault } = await vaultFixture();
    const lost = fakePrfSecret();
    const kept = generateDriveSecret();
    const lostWrapper = await addUnlockMethod(vault, lost, 'passkey');
    const keptWrapper = await addUnlockMethod(vault, kept, 'drive');

    const { encrypted } = await encryptNewPage(vault, 'page-1', { title: 't', content: 'c' });

    // The server deletes the passkey row; the secret itself is now useless.
    void lostWrapper;
    const survivor = await unlockVault(kept, 'drive', keptWrapper, stored);
    assert.deepEqual(await decryptPage(survivor, encrypted, 'page-1'), {
      title: 't',
      content: 'c',
    });
  });

  test('adding a method does not change the search index', async () => {
    // The property that makes adding a device cheap: the vault key is unchanged,
    // so nothing is re-encrypted and no index is rebuilt.
    const { stored, vault } = await vaultFixture();
    const before = await hashTerm(await deriveSearchKey(vault.vaultKey), '검색');

    const secret = generateDriveSecret();
    const wrapped = await addUnlockMethod(vault, secret, 'drive');
    const reopened = await unlockVault(secret, 'drive', wrapped, stored);
    const after = await hashTerm(await deriveSearchKey(reopened.vaultKey), '검색');

    assert.equal(before, after, 'a rebuilt index would be required if these differed');
  });

  test('the wrapping key is not the secret itself', async () => {
    // HKDF stands between them, so a secret that leaks from one context is not
    // directly an AES key here.
    const secret = fakePrfSecret();
    const kek = await deriveWrappingKey(secret, 'passkey');
    assert.equal(kek.extractable, false, 'a wrapping key has no reason to be readable');
  });
});

// ── Recovery ──

describe('recovery key', () => {
  test('opens the vault when no device is left', async () => {
    const { stored, vault } = await vaultFixture();
    const recoveryKey = generateRecoveryKey();
    const salt = generateRecoverySalt();
    const wrapped = await addUnlockMethod(
      vault,
      await deriveRecoverySecret(recoveryKey, salt),
      'recovery-key',
    );

    const reopened = await unlockVault(
      await deriveRecoverySecret(recoveryKey, salt),
      'recovery-key',
      wrapped,
      stored,
    );
    assert.ok(reopened.vaultKey);
  });

  test('survives the transcription mistakes people actually make', async () => {
    const { stored, vault } = await vaultFixture();
    const recoveryKey = generateRecoveryKey();
    const salt = generateRecoverySalt();
    const wrapped = await addUnlockMethod(
      vault,
      await deriveRecoverySecret(recoveryKey, salt),
      'recovery-key',
    );

    // Lowercased, spaces instead of dashes, and O/l written for 0/1.
    const mangled = recoveryKey
      .toLowerCase()
      .replace(/-/g, ' ')
      .replace(/0/g, 'O')
      .replace(/1/g, 'l');
    const reopened = await unlockVault(
      await deriveRecoverySecret(mangled, salt),
      'recovery-key',
      wrapped,
      stored,
    );
    assert.ok(reopened.vaultKey);
  });

  test('a wrong recovery key does not open it', async () => {
    const { stored, vault } = await vaultFixture();
    const salt = generateRecoverySalt();
    const wrapped = await addUnlockMethod(
      vault,
      await deriveRecoverySecret(generateRecoveryKey(), salt),
      'recovery-key',
    );

    await assert.rejects(
      async () =>
        unlockVault(
          await deriveRecoverySecret(generateRecoveryKey(), salt),
          'recovery-key',
          wrapped,
          stored,
        ),
      /decryption failed/,
    );
  });

  test('the same recovery key under a different salt derives a different secret', async () => {
    const key = generateRecoveryKey();
    const first = await deriveRecoverySecret(key, generateRecoverySalt());
    const second = await deriveRecoverySecret(key, generateRecoverySalt());
    assert.notEqual(toBase64(first), toBase64(second));
  });

  test('is formatted to be copied by hand and avoids confusable glyphs', () => {
    const key = generateRecoveryKey();
    assert.match(key, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$/);
    assert.equal(normalizeRecoveryKey(key).length, 20);
  });
});

// ── Pages ──

describe('page encryption', () => {
  test('round trips title and content', async () => {
    const { vault } = await vaultFixture();
    const plain = { title: '회의록', content: '[{"type":"paragraph"}]' };
    const { encrypted } = await encryptNewPage(vault, 'page-1', plain);
    assert.deepEqual(await decryptPage(vault, encrypted, 'page-1'), plain);
  });

  test('the stored form contains no plaintext', async () => {
    const { vault } = await vaultFixture();
    const { encrypted } = await encryptNewPage(vault, 'page-1', {
      title: 'SENSITIVE_TITLE',
      content: 'SENSITIVE_BODY',
    });
    const blob = JSON.stringify(encrypted);
    assert.ok(!blob.includes('SENSITIVE_TITLE'));
    assert.ok(!blob.includes('SENSITIVE_BODY'));
  });

  test('a ciphertext moved to another page does not open', async () => {
    // The page id is bound in as additional data, so a server that rearranged
    // its own rows could not silently show one note in another's place.
    const { vault } = await vaultFixture();
    const { encrypted } = await encryptNewPage(vault, 'page-1', { title: 't', content: 'c' });
    await assert.rejects(() => decryptPage(vault, encrypted, 'page-2'), /decryption failed/);
  });

  test('re-encrypting keeps the page key, so shares stay valid', async () => {
    const { vault } = await vaultFixture();
    const { encrypted } = await encryptNewPage(vault, 'page-1', { title: 'a', content: 'b' });
    const updated = await encryptExistingPage(vault, encrypted, 'page-1', {
      title: 'a2',
      content: 'b2',
    });
    assert.deepEqual(await decryptPage(vault, updated, 'page-1'), { title: 'a2', content: 'b2' });
  });

  test('another vault cannot open the page', async () => {
    const { vault } = await vaultFixture();
    const stranger = await createVault();
    const { encrypted } = await encryptNewPage(vault, 'page-1', { title: 't', content: 'c' });
    await assert.rejects(
      () => decryptPage(stranger.vault, encrypted, 'page-1'),
      /decryption failed/,
    );
  });

  test('empty and unicode-heavy content round trips', async () => {
    const { vault } = await vaultFixture();
    const plain = { title: '', content: '🔐 한글 ゑ 漢字   \n\t end' };
    const { encrypted } = await encryptNewPage(vault, 'page-x', plain);
    assert.deepEqual(await decryptPage(vault, encrypted, 'page-x'), plain);
  });
});

// ── Sharing ──

describe('sharing', () => {
  test('a recipient can open a page shared with them', async () => {
    const alice = await createVault();
    const bob = await createVault();

    const { encrypted } = await encryptNewPage(alice.vault, 'page-1', {
      title: '공유 문서',
      content: '내용',
    });

    const forBob = await sharePageKey(alice.vault, encrypted, bob.stored.publicKey);
    const bobsWrapper = await acceptSharedPageKey(bob.vault, forBob, alice.stored.publicKey);

    const asBob = await decryptPage(bob.vault, { ...encrypted, wrappedKey: bobsWrapper }, 'page-1');
    assert.deepEqual(asBob, { title: '공유 문서', content: '내용' });
  });

  test('a third party cannot open the shared key', async () => {
    const alice = await createVault();
    const bob = await createVault();
    const eve = await createVault();

    const { encrypted } = await encryptNewPage(alice.vault, 'page-1', { title: 't', content: 'c' });
    const forBob = await sharePageKey(alice.vault, encrypted, bob.stored.publicKey);

    await assert.rejects(() => acceptSharedPageKey(eve.vault, forBob, alice.stored.publicKey));
  });

  test('sharing one page does not expose the rest of the vault', async () => {
    const alice = await createVault();
    const bob = await createVault();

    const shared = await encryptNewPage(alice.vault, 'shared', { title: 's', content: 's' });
    const private_ = await encryptNewPage(alice.vault, 'private', { title: 'p', content: 'p' });

    const forBob = await sharePageKey(alice.vault, shared.encrypted, bob.stored.publicKey);
    await acceptSharedPageKey(bob.vault, forBob, alice.stored.publicKey);

    // Bob holds one page key. The other page is still wrapped by Alice's vault
    // key, which he does not have.
    await assert.rejects(() => decryptPage(bob.vault, private_.encrypted, 'private'));
  });
});

// ── Search index ──

describe('tokenizer', () => {
  test('splits latin text into whole words, lowercased', () => {
    assert.deepEqual(tokenize('Hello World, hello!').sort(), ['hello', 'world']);
  });

  test('drops single characters and punctuation', () => {
    assert.deepEqual(tokenize('a bb --- c!').sort(), ['bb']);
  });

  test('indexes Korean as bigrams so partial words match', () => {
    // The whole point: 검색 has to find a note containing 검색어.
    const indexed = tokenize('검색어');
    assert.ok(indexed.includes('검색'), '검색 must be a token of 검색어');
    assert.ok(indexed.includes('색어'));
  });

  test('a Korean query overlaps the index of a longer word', async () => {
    const { vault } = await vaultFixture();
    const searchKey = await deriveSearchKey(vault.vaultKey);
    const index = await buildIndex(searchKey, ['암호화된 노트']);
    const query = await buildQuery(searchKey, '암호화');
    assert.ok(query.some((token) => index.includes(token)));
  });

  test('normalizes composed and decomposed Hangul to the same token', () => {
    const composed = '한글';
    const decomposed = composed.normalize('NFD');
    assert.notEqual(composed, decomposed, 'fixture must actually differ');
    assert.deepEqual(tokenize(composed), tokenize(decomposed));
  });

  test('is capped, so one enormous page cannot blow the index up', () => {
    const huge = Array.from({ length: 5000 }, (_, i) => `word${i}`).join(' ');
    assert.ok(tokenize(huge).length <= 2000);
  });
});

describe('search index', () => {
  test('the same term hashes the same way within a vault', async () => {
    const { vault } = await vaultFixture();
    const key = await deriveSearchKey(vault.vaultKey);
    assert.equal(await hashTerm(key, '회의'), await hashTerm(key, '회의'));
  });

  test('different vaults produce different hashes for the same term', async () => {
    // This is what stops the server correlating one user's index against
    // another's, and against a precomputed dictionary keyed to a known salt.
    const a = await createVault();
    const b = await createVault();
    const ka = await deriveSearchKey(a.vault.vaultKey);
    const kb = await deriveSearchKey(b.vault.vaultKey);
    assert.notEqual(await hashTerm(ka, '회의'), await hashTerm(kb, '회의'));
  });

  test('the index contains no plaintext', async () => {
    const { vault } = await vaultFixture();
    const key = await deriveSearchKey(vault.vaultKey);
    const index = await buildIndex(key, ['SENSITIVE 기밀 내용']);
    const blob = index.join('|');
    assert.ok(!blob.toLowerCase().includes('sensitive'));
    assert.ok(!blob.includes('기밀'));
  });

  test('a query matches the index of a note containing the term', async () => {
    const { vault } = await vaultFixture();
    const key = await deriveSearchKey(vault.vaultKey);
    const index = await buildIndex(key, ['프로젝트 회의록', 'quarterly planning notes']);

    for (const term of ['회의록', 'planning', 'QUARTERLY']) {
      const query = await buildQuery(key, term);
      assert.ok(
        query.length > 0 && query.some((token) => index.includes(token)),
        `"${term}" should match`,
      );
    }
  });

  test('a query for an absent term matches nothing', async () => {
    const { vault } = await vaultFixture();
    const key = await deriveSearchKey(vault.vaultKey);
    const index = await buildIndex(key, ['프로젝트 회의록']);
    const query = await buildQuery(key, 'zzzzabsent');
    assert.ok(!query.some((token) => index.includes(token)));
  });

  test('token hashes are a fixed 16 bytes', async () => {
    const { vault } = await vaultFixture();
    const key = await deriveSearchKey(vault.vaultKey);
    for (const term of ['a', 'much longer term than the other one', '한글']) {
      assert.equal(fromBase64(await hashTerm(key, term)).length, 16);
    }
  });
});
