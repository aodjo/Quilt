import { scrypt, timingSafeEqual, randomBytes } from 'node:crypto';
import { Buffer } from 'node:buffer';

export function validPassword(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length >= 12 && value.length <= 256;
}

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 16384, r: 8, p: 5 }, (error, value) =>
      error ? reject(error) : resolve(value));
  });
}

export async function hashPassword(password: string) {
  const salt = btoa(String.fromCharCode(...randomBytes(16)));
  return `scrypt-v1$${salt}$${btoa(String.fromCharCode(...await derive(password, salt)))}`;
}

export async function matchesPassword(password: string, encoded: string | undefined) {
  const [version, salt, key] = (encoded ?? '').split('$');
  const actual = await derive(password, salt || 'unknown-account');
  const expected = Buffer.from(key || '', 'base64');
  return version === 'scrypt-v1' && expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function matchSetupToken(expected: string | undefined, input: unknown) {
  if (!expected || expected.length < 32 || typeof input !== 'string') return false;
  const a = Buffer.from(expected), b = Buffer.from(input);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function savePassword(db: D1Database, id: string, hash: string, temporary: boolean) {
  return db.prepare(`INSERT INTO local_passwords(user_id,password_hash,temporary) VALUES (?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET password_hash=excluded.password_hash,
    temporary=excluded.temporary, attempts=0, window_start=0`).bind(id, hash, temporary ? 1 : 0);
}
