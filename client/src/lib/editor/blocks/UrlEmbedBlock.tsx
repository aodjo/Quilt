/**
 * UrlEmbedBlock - URL bookmark card with Open Graph preview.
 *
 * Shows input form when no URL is set. After URL submission,
 * fetches OG metadata from server and displays a rich preview card.
 */
import { useState, useRef, useEffect, useCallback } from 'react';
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
  const [ogData, setOgData] = useState<OgData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const fetchOg = useCallback(
    async (targetUrl: string) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/og?url=${encodeURIComponent(targetUrl)}`);
        if (!res.ok) {
          setError(t('urlEmbed.loadFailed'));
          setLoading(false);
          return;
        }
        const data = await res.json();
        setOgData(data);
      } catch {
        setError(t('urlEmbed.networkError'));
      }
      setLoading(false);
    },
    [t],
  );

  // Fetch OG data when URL is set
  useEffect(() => {
    if (block.props.url) {
      fetchOg(block.props.url);
    }
  }, [block.props.url, fetchOg]);

  // Focus input on mount if no URL
  useEffect(() => {
    if (!block.props.url && inputRef.current) {
      inputRef.current.focus();
    }
  }, [block.props.url]);

  const handleSubmit = useCallback(() => {
    let finalUrl = url.trim();
    if (!finalUrl) return;
    if (!/^https?:\/\//i.test(finalUrl)) {
      finalUrl = 'https://' + finalUrl;
    }
    onPropsChange({ url: finalUrl });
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

  if (loading) {
    return <div className="quilt-url-embed quilt-url-embed-loading">{t('urlEmbed.loading')}</div>;
  }

  if (error) {
    return (
      <div className="quilt-url-embed quilt-url-embed-error">
        <a href={block.props.url} target="_blank" rel="noopener noreferrer">
          {block.props.url}
        </a>
        <span className="quilt-url-error-msg">{error}</span>
      </div>
    );
  }

  // OG preview card
  return (
    <a
      className="quilt-url-embed quilt-url-card"
      href={block.props.url}
      target="_blank"
      rel="noopener noreferrer"
    >
      <div className="quilt-url-card-body">
        <div className="quilt-url-card-title">{ogData?.title || block.props.url}</div>
        {ogData?.description && <div className="quilt-url-card-desc">{ogData.description}</div>}
        <div className="quilt-url-card-meta">
          {ogData?.favicon && (
            <img className="quilt-url-card-favicon" src={ogData.favicon} alt="" />
          )}
          <span>{ogData?.siteName || new URL(block.props.url).hostname}</span>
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
