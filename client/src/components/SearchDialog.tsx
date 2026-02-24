import { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import * as api from '../lib/api';
import { useI18n } from '../i18n';

interface Props {
  open: boolean;
  onClose: () => void;
}

interface SearchResult {
  id: string;
  title: string;
  type: string;
  icon: string;
  snippet: string;
}

export function SearchDialog({ open, onClose }: Props) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [selected, setSelected] = useState(0);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    if (open) {
      setQuery('');
      setResults([]);
      setSelected(0);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [open]);

  const doSearch = useCallback((q: string) => {
    if (!q.trim()) {
      setResults([]);
      return;
    }
    setLoading(true);
    api.search(q)
      .then(data => {
        setResults(data.results);
        setSelected(0);
      })
      .catch(() => setResults([]))
      .finally(() => setLoading(false));
  }, []);

  const handleChange = (value: string) => {
    setQuery(value);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => doSearch(value), 250);
  };

  const go = (result: SearchResult) => {
    navigate(`/${result.id}`);
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelected(s => Math.min(s + 1, results.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelected(s => Math.max(s - 1, 0));
    } else if (e.key === 'Enter' && results[selected]) {
      go(results[selected]);
    } else if (e.key === 'Escape') {
      onClose();
    }
  };

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  if (!open) return null;

  return (
    <div className="search-overlay" onClick={onClose}>
      <div className="search-dialog" onClick={e => e.stopPropagation()}>
        <div className="search-input-wrap">
          <svg className="search-icon" width="16" height="16" viewBox="0 0 16 16" fill="none">
            <path d="M11.5 11.5L14 14" stroke="#91918e" strokeWidth="1.5" strokeLinecap="round"/>
            <circle cx="7" cy="7" r="5" stroke="#91918e" strokeWidth="1.5"/>
          </svg>
          <input
            ref={inputRef}
            className="search-input"
            placeholder={t('search.placeholder')}
            value={query}
            onChange={e => handleChange(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <kbd className="search-kbd">ESC</kbd>
        </div>
        {query.trim() && (
          <div className="search-results">
            {loading && <div className="search-empty">{t('search.loading')}</div>}
            {!loading && results.length === 0 && <div className="search-empty">{t('search.noResults')}</div>}
            {results.map((r, i) => (
              <div
                key={r.id}
                className={`search-result-item ${i === selected ? 'selected' : ''}`}
                onClick={() => go(r)}
                onMouseEnter={() => setSelected(i)}
              >
                <span className="search-result-icon">
                  {r.icon || (r.type === 'database' ? '\ud83d\uddc2\ufe0f' : '\ud83d\udcc4')}
                </span>
                <div className="search-result-content">
                  <div className="search-result-name">{r.title}</div>
                  {r.snippet && <div className="search-result-snippet">{r.snippet}</div>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
