import type { DbValue } from '../../../worker/src/lib/database-types';

export function formFileUrls(value: DbValue | undefined): string[] {
  return (Array.isArray(value) ? value : [value]).filter((entry): entry is string =>
    typeof entry === 'string' && /^(?:\/uploads\/|https?:\/\/)/i.test(entry));
}

export type FormFileUploadCache = WeakMap<File, { scope: string; propertyId: string; url: string }>;

export async function stageSelectedFormFiles(
  files: File[], cache: FormFileUploadCache, scope: string, propertyId: string,
  upload: (file: File) => Promise<{ url: string }>,
): Promise<string[]> {
  const urls: string[] = [];
  for (const file of files) {
    const cached = cache.get(file);
    if (cached?.scope === scope && cached.propertyId === propertyId) urls.push(cached.url);
    else {
      const { url } = await upload(file);
      cache.set(file, { scope, propertyId, url });
      urls.push(url);
    }
  }
  return urls;
}
