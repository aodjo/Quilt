export const MAX_FORM_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_FORM_FILES_PER_QUESTION = 20;

export const isFormFileKey = (key: string) => key.startsWith('form-upload-');

export function formUploadKey(name: string) {
  const safe = name.replace(/[\u0000-\u001f\u007f/\\]/gu, '_').trim() || 'attachment';
  // Bound the encoded name so the same key fits the self-host filesystem and R2.
  const bytes = new TextEncoder().encode(safe).subarray(0, 132);
  const encoded = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `form-upload-${crypto.randomUUID()}-${encoded}.bin`;
}

export function formUploadName(key: string) {
  const match = /^form-upload-[a-f0-9-]{36}-([A-Za-z0-9_-]{1,176})\.bin$/.exec(key);
  if (!match?.[1]) return undefined;
  try {
    const bytes = Uint8Array.from(atob(match[1].replace(/-/g, '+').replace(/_/g, '/')), (character) => character.charCodeAt(0));
    return new TextDecoder().decode(bytes).replace(/\uFFFD$/, '');
  } catch {
    return undefined;
  }
}
