import type { DbFormView } from './database-types';
import { UPLOAD_IMAGE_PATH } from './upload-format';

export function formCoverImage(cover?: string) {
  const match = /^image:(\d{1,3}):(.+)$/.exec(cover ?? '');
  if (!match || Number(match[1]) > 100) return;
  return { position: Number(match[1]), url: match[2]! };
}

export function formIconImage(icon?: string) {
  return icon?.startsWith('image:') ? icon.slice('image:'.length) : undefined;
}

function validImageUrl(url: string) {
  if (UPLOAD_IMAGE_PATH.test(url)) return true;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function validFormIcon(icon: string) {
  const image = formIconImage(icon);
  return image === undefined ? icon.length <= 100 : validImageUrl(image);
}

export function validFormCover(cover: string) {
  const image = formCoverImage(cover);
  return !!(image && validImageUrl(image.url)) || /^#[a-f0-9]{6}$/i.test(cover) ||
    /^linear-gradient\(135deg, #[a-f0-9]{6} 0%, #[a-f0-9]{6} 100%\)$/i.test(cover);
}

export function formImageAsset(form: Pick<DbFormView, 'icon' | 'cover'> | undefined, kind: 'icon' | 'cover') {
  const url = kind === 'icon' ? formIconImage(form?.icon) : formCoverImage(form?.cover)?.url;
  return url && UPLOAD_IMAGE_PATH.test(url) ? url.slice('/uploads/'.length) : undefined;
}
