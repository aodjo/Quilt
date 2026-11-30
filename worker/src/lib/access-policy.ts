import type { SsoConfig } from '../types';

type EmailIdentity = { email: string | null; emailVerified: boolean };

/** Exact domains only: allowing example.com does not include its subdomains. */
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeAccessEntries(value: unknown, kind: 'email' | 'domain'): string[] {
  if (!Array.isArray(value) || value.length > 500) throw new Error('Invalid access list');
  const entries = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') throw new Error('Invalid access list entry');
    const normalized = raw.trim().toLowerCase();
    const entry = kind === 'domain' ? normalized.replace(/^@/, '') : normalized;
    if (!entry) continue;
    const parts = entry.split('@');
    const valid =
      kind === 'domain'
        ? entry.length <= 253 && DOMAIN.test(entry)
        : entry.length <= 254 &&
          parts.length === 2 &&
          /^[^\s<>]+$/.test(parts[0] ?? '') &&
          DOMAIN.test(parts[1] ?? '');
    if (!valid) throw new Error('Invalid access list entry');
    entries.add(entry);
  }
  return [...entries];
}

export function isBlockedIdentity(
  identity: EmailIdentity,
  config: SsoConfig,
  adminEmail?: string,
): boolean {
  const email = (identity.email ?? '').trim().toLowerCase();
  if (!email) return false;
  // The verified deployment administrator must remain able to change policy.
  if (identity.emailVerified && email === (adminEmail ?? '').trim().toLowerCase()) return false;
  const domain = email.split('@')[1] ?? '';
  return config.blockedEmails.includes(email) || config.blockedDomains.includes(domain);
}
