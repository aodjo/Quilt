/**
 * UrlEmbedBlock - URL bookmark card with Open Graph preview.
 *
 * Shows input form when no URL is set. After URL submission,
 * fetches OG metadata from server and displays a rich preview card.
 */
import { useState, useRef, useEffect, useCallback } from 'react';
import { isSafeDocumentLink } from '../../../../../worker/src/lib/document-blocks';
import { UPLOAD_IMAGE_PATH } from '../../../../../worker/src/lib/upload-format';
import type { Block } from '../types';
import { useI18n } from '../../../i18n';

/**
 * Open Graph metadata for URL previews.
 *
 * @property title - Page title
 * @property description - Page description
 * @property image - Preview image URL
 * @property siteName - Website name
 * @property favicon - Site favicon URL
 * @property url - Canonical URL
 */
interface OgData {
  title: string;
  description: string;
  image: string;
  siteName: string;
  favicon: string;
  url: string;
}

/**
 * Props for UrlEmbedBlock component.
 *
 * @property block - Block data with url in props
 * @property onPropsChange - Callback to update block props
 */
interface Props {
  block: Block;
  onPropsChange: (props: Partial<Block['props']>) => void;
}

type Preview = { url: string } & ({ data: OgData } | { error: string });

function parseBookmark(value: string | undefined) {
  if (!isSafeDocumentLink(value)) return;
  try {
    return new URL(value, window.location.origin);
  } catch {
    return undefined;
  }
}

/**
 * Renders a URL embed with input form or OG preview card.
 *
 * States:
 * - No URL: Shows input form
 * - Loading: Shows loading indicator
 * - Error: Shows plain link with error
 * - Success: Shows rich preview card with OG data
 *
 * @param props - UrlEmbedBlock props
 * @returns URL input form or preview card
 */
export function UrlEmbedBlock({ block, onPropsChange }: Props) {
  const { t } = useI18n();
  const [url, setUrl] = useState(block.props.url || '');
  const [preview, setPreview] = useState<Preview | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const storedUrl = block.props.url;
  const bookmark = parseBookmark(storedUrl);
  const href = bookmark ? storedUrl : undefined;
  const webUrl = href && /^https?:\/\//i.test(href) ? href : undefined;

  useEffect(() => {
    if (!webUrl) return;
    const controller = new AbortController();
    const { signal } = controller;
    const targetUrl = webUrl;
    async function fetchOg() {
      try {
        const res = await fetch(`/api/og?url=${encodeURIComponent(targetUrl)}`, { signal });
        if (!res.ok) {
          if (!signal.aborted) setPreview({ url: targetUrl, error: t('urlEmbed.loadFailed') });
          return;
        }
        const data: OgData = await res.json();
        if (!signal.aborted) setPreview({ url: targetUrl, data });
      } catch {
        if (!signal.aborted) setPreview({ url: targetUrl, error: t('urlEmbed.networkError') });
      }
    }
    void fetchOg();
    return () => controller.abort();
  }, [webUrl, t]);

  // Focus input on mount if no URL
  useEffect(() => {
    if (!block.props.url && inputRef.current) {
      inputRef.current.focus();
    }
  }, [block.props.url]);

  const handleSubmit = useCallback(() => {
    let finalUrl = url.trim();
    if (!finalUrl) return;
    if (!isSafeDocumentLink(finalUrl)) {
      finalUrl = 'https://' + finalUrl;
    }
    if (parseBookmark(finalUrl)) onPropsChange({ url: finalUrl });
  }, [url, onPropsChange]);

  // URL input form
  if (!block.props.url) {
    return (
      <div className="quilt-url-embed quilt-url-embed-input">
        <input
          ref={inputRef}
          type="text"
          className="quilt-url-input"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleSubmit();
            }
          }}
          placeholder={t('urlEmbed.placeholder')}
        />
        <button className="quilt-url-submit" onClick={handleSubmit}>
          {t('urlEmbed.submit')}
        </button>
      </div>
    );
  }

  if (!webUrl) {
    if (!href) return <div className="quilt-url-embed">{storedUrl}</div>;
    const image = UPLOAD_IMAGE_PATH.exec(href);
    return <a className="quilt-url-embed" href={href} target="_blank" rel="noopener noreferrer">
      {image ? <img className="quilt-upload-embed" src={href} alt={`${image[1]}.${image[2]}`} /> : href}
    </a>;
  }

  if (preview?.url !== webUrl) {
    return <div className="quilt-url-embed quilt-url-embed-loading">{t('urlEmbed.loading')}</div>;
  }

  if ('error' in preview) {
    return (
      <div className="quilt-url-embed quilt-url-embed-error">
        <a href={webUrl} target="_blank" rel="noopener noreferrer">
          {webUrl}
        </a>
        <span className="quilt-url-error-msg">{preview.error}</span>
      </div>
    );
  }

  const ogData = preview.data;
  // OG preview card
  return (
    <a
      className="quilt-url-embed quilt-url-card"
      href={webUrl}
      target="_blank"
      rel="noopener noreferrer"
    >
      <div className="quilt-url-card-body">
        <div className="quilt-url-card-title">{ogData?.title || webUrl}</div>
        {ogData?.description && <div className="quilt-url-card-desc">{ogData.description}</div>}
        <div className="quilt-url-card-meta">
          {ogData?.favicon && (
            <img className="quilt-url-card-favicon" src={ogData.favicon} alt="" />
          )}
          <span>{ogData?.siteName || bookmark?.hostname}</span>
        </div>
      </div>
      {ogData?.image && (
        <div className="quilt-url-card-image">
          <img src={ogData.image} alt="" />
        </div>
      )}
    </a>
  );
}
