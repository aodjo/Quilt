import { isDocumentBlockId } from './document-blocks';

export interface CommentTextRange {
  blockId: string;
  start: number;
  end: number;
  quote: string;
  prefix?: string;
  suffix?: string;
  relativeStart?: string;
  relativeEnd?: string;
}

export interface CommentTextAnchor {
  ranges: CommentTextRange[];
}

export const MAX_COMMENT_TEXT_RANGES = 32;
export const MAX_COMMENT_TEXT_QUOTE_LENGTH = 12_000;
export const MAX_COMMENT_TEXT_CONTEXT_LENGTH = 32;
const MAX_RELATIVE_POSITION_LENGTH = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isRelativePosition(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_RELATIVE_POSITION_LENGTH ||
      !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return false;
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  try {
    return btoa(atob(base64)).replace(/=+$/, '') === base64.replace(/=+$/, '');
  } catch {
    return false;
  }
}

/** Validate the immutable selection snapshot without reading mutable document content. */
export function normalizeCommentTextAnchor(value: unknown, rootBlockId: unknown): CommentTextAnchor | undefined {
  if (!isDocumentBlockId(rootBlockId) || !isRecord(value) || !Array.isArray(value.ranges) ||
      value.ranges.length === 0 || value.ranges.length > MAX_COMMENT_TEXT_RANGES) return;
  const seen = new Set<string>();
  const ranges: CommentTextRange[] = [];
  let total = 0;
  for (const raw of value.ranges) {
    if (!isRecord(raw)) return;
    const { blockId, start, end, quote, prefix, suffix, relativeStart, relativeEnd } = raw;
    if (!isDocumentBlockId(blockId) || seen.has(blockId) ||
        typeof start !== 'number' || typeof end !== 'number' ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start ||
        typeof quote !== 'string' || quote.length !== end - start) return;
    if (prefix !== undefined && (typeof prefix !== 'string' || prefix.length > MAX_COMMENT_TEXT_CONTEXT_LENGTH)) return;
    if (suffix !== undefined && (typeof suffix !== 'string' || suffix.length > MAX_COMMENT_TEXT_CONTEXT_LENGTH)) return;
    if (relativeStart !== undefined || relativeEnd !== undefined) {
      if (!isRelativePosition(relativeStart) || !isRelativePosition(relativeEnd)) return;
    }
    total += quote.length;
    if (total > MAX_COMMENT_TEXT_QUOTE_LENGTH) return;
    seen.add(blockId);
    ranges.push({
      blockId, start, end, quote,
      ...(prefix !== undefined && { prefix }),
      ...(suffix !== undefined && { suffix }),
      ...(typeof relativeStart === 'string' && typeof relativeEnd === 'string' && { relativeStart, relativeEnd }),
    });
  }
  if (ranges[0]?.blockId === rootBlockId) return { ranges };
}

export function readCommentTextAnchor(value: unknown, rootBlockId: unknown): CommentTextAnchor | undefined {
  if (typeof value !== 'string') return;
  try {
    return normalizeCommentTextAnchor(JSON.parse(value), rootBlockId);
  } catch {
    return undefined;
  }
}
