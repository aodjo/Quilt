import { PageIconMark } from './PageIconMark';
import { useState, useEffect, useRef, useId } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { Archive, Search, X, FileText, Table2, LoaderCircle } from 'lucide-react';
import { searchContentStatuses, type SearchContentStatus } from '../../../worker/src/lib/search-content-status';
import * as api from '../lib/api';
import { useAppContext } from '../App';
import { useWorkspaces } from '../workspaces';
import { useI18n } from '../i18n';
import { recentPages } from '../lib/recentPages';
import { editedTime } from '../lib/editedTime';
import { searchHighlights } from '../lib/searchText';

interface Props {
  open: boolean;
  onClose: () => void;
}
const DEFAULT_FILTERS = {
  type: 'all' as 'all' | 'doc' | 'database',
  titleOnly: false,
  days: '',
  sort: 'relevance',
  contentStatus: 'active' as SearchContentStatus,
};

function Highlight({ text, query }: { text: string; query: string }) {
  const ranges = searchHighlights(text, query);
  return (
    <>
      {ranges.map((range, index) => {
        const before = text.slice(index ? ranges[index - 1].end : 0, range.start);
        return (
          <span key={range.start}>
            {before}
            <mark>{text.slice(range.start, range.end)}</mark>
          </span>
        );
      })}
      {text.slice(ranges[ranges.length - 1]?.end ?? 0)}
    </>
  );
}

function SearchPanel({ onClose }: { onClose: () => void }) {
  const { t, locale } = useI18n();
  const { user } = useAppContext();
  const workspace = useWorkspaces().active;
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const [composing, setComposing] = useState(false);
  const composition = useRef(false);
  const [retry, setRetry] = useState(0);
  const [data, setData] = useState<{
    key: string;
    response?: api.SearchResponse;
    error?: boolean;
  } | null>(null);
  const [selection, setSelection] = useState({ key: '', index: 0 });
  const dialog = useRef<HTMLDialogElement>(null),
    input = useRef<HTMLInputElement>(null),
    list = useRef<HTMLDivElement>(null);
  const origin = useRef(document.activeElement as HTMLElement | null);
  const [recentIds] = useState(() =>
    user ? recentPages(user.id, workspace.id).map((visit) => visit.id) : [],
  );
  const listId = useId(),
    descriptionId = useId();
  const key = JSON.stringify([query.trim(), filters, retry]);
  const current = data?.key === key ? data : null;
  const loading = !current || composing;
  const filtered =
    filters.type !== 'all' || filters.titleOnly || !!filters.days || filters.sort !== 'relevance' ||
    filters.contentStatus !== 'active';
  const isStart = !query.trim() && !filtered;
  const response = current?.response;
  const recent = isStart ? (response?.recent ?? []) : [];
  const recentSet = new Set(recent.map((page) => page.id));
  const found = (response?.results ?? []).filter((page) => !recentSet.has(page.id));
  const groups = isStart
    ? [
        { key: 'recent', label: t('search.recent'), items: recent },
        { key: 'edited', label: t('search.recentlyEdited'), items: found },
      ]
    : [{ key: 'results', label: t('search.results'), items: found }];
  const rows = loading ? [] : groups.flatMap((group) => group.items);
  const selected =
    selection.key === key ? Math.max(0, Math.min(selection.index, rows.length - 1)) : 0;
  const select = (index: number) => setSelection({ key, index });

  useEffect(() => {
    const element = dialog.current!;
    const previous = origin.current;
    element.showModal();
    input.current?.focus({ preventScroll: true });
    return () => {
      element.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    if (composing) return;
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        void api
          .search(
            query.trim(),
            { ...filters, recentIds: isStart ? recentIds : [] },
            controller.signal,
          )
          .then((response) => {
            if (!controller.signal.aborted) setData({ key, response });
          })
          .catch(() => {
            if (!controller.signal.aborted) setData({ key, error: true });
          });
      },
      query.trim() ? 200 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, filters, composing, recentIds, isStart, key]);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected, response]);

  const go = (page: api.SearchResult) => {
    onClose();
    navigate(`/${page.id}`);
  };
  const keyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (composition.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (rows.length)
        select(
          Math.max(0, Math.min(rows.length - 1, selected + (event.key === 'ArrowDown' ? 1 : -1))),
        );
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const page = rows[selected];
      if (page) {
        if (event.metaKey || event.ctrlKey)
          window.open(`/${page.id}`, '_blank', 'noopener,noreferrer');
        else go(page);
      }
    }
  };
  const updateFilter = <K extends keyof typeof filters>(name: K, value: (typeof filters)[K]) =>
    setFilters((current) => ({ ...current, [name]: value }));

  return createPortal(
    <dialog
      ref={dialog}
      className="search-dialog"
      aria-label={t('search.dialog')}
      onCancel={(event) => {
        event.preventDefault();
        if (!composition.current) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="search-input-wrap">
        <Search size={22} className="search-icon" aria-hidden="true" />
        <input
          ref={input}
          className="search-input"
          role="combobox"
          aria-label={t('search.dialog')}
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={rows.length ? `${listId}-${selected}` : undefined}
          aria-describedby={descriptionId}
          placeholder={t('search.inWorkspace', { name: workspace.name })}
          value={query}
          maxLength={100}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={keyDown}
          onCompositionStart={() => {
            composition.current = true;
            setComposing(true);
          }}
          onCompositionEnd={(event) => {
            composition.current = false;
            setComposing(false);
            setQuery(event.currentTarget.value);
          }}
        />
        {query && (
          <button
            type="button"
            className="search-icon-button"
            aria-label={t('search.clear')}
            onClick={() => {
              setQuery('');
              input.current?.focus();
            }}
          >
            <X size={16} />
          </button>
        )}
        <button
          type="button"
          className="search-icon-button search-close"
          aria-label={t('search.close')}
          onClick={onClose}
        >
          <kbd>esc</kbd>
        </button>
      </div>
      <div className="search-filters" role="group" aria-label={t('search.filters')}>
        <label className={`search-title-only${filters.titleOnly ? ' active' : ''}`}>
          <input
            type="checkbox"
            checked={filters.titleOnly}
            onChange={(event) => updateFilter('titleOnly', event.target.checked)}
          />
          {t('search.titleOnly')}
        </label>
        <select
          aria-label={t('search.type')}
          value={filters.type}
          onChange={(event) => updateFilter('type', event.target.value as typeof filters.type)}
        >
          <option value="all">{t('search.allTypes')}</option>
          <option value="doc">{t('search.documents')}</option>
          <option value="database">{t('search.databases')}</option>
        </select>
        <select aria-label={t('search.archiveStatus')} data-search-content-status="" value={filters.contentStatus}
          onChange={(event) => updateFilter('contentStatus', event.target.value as SearchContentStatus)}>
          {searchContentStatuses.map((status) => <option key={status} value={status}>
            {t(`search.archiveStatus.${status}`)}
          </option>)}
        </select>
        <select
          aria-label={t('search.edited')}
          value={filters.days}
          onChange={(event) => updateFilter('days', event.target.value)}
        >
          <option value="">{t('search.anyTime')}</option>
          <option value="7">{t('search.week')}</option>
          <option value="30">{t('search.month')}</option>
        </select>
        <select
          className="search-sort"
          aria-label={t('search.sort')}
          value={filters.sort}
          onChange={(event) => updateFilter('sort', event.target.value)}
        >
          <option value="relevance">{t('search.relevance')}</option>
          <option value="edited-desc">{t('search.editedNewest')}</option>
          <option value="edited-asc">{t('search.editedOldest')}</option>
          <option value="created-desc">{t('search.createdNewest')}</option>
          <option value="created-asc">{t('search.createdOldest')}</option>
        </select>
        {filtered && (
          <button
            type="button"
            className="search-reset"
            onClick={() => setFilters(DEFAULT_FILTERS)}
          >
            {t('search.reset')}
          </button>
        )}
      </div>
      <div
        ref={list}
        className="search-results"
        role="listbox"
        aria-label={t('search.results')}
        aria-busy={loading}
        id={listId}
      >
        {loading ? (
          <div className="search-empty" role="status">
            <LoaderCircle size={20} className="document-saving-spinner" />
            {t('search.loading')}
          </div>
        ) : current?.error ? (
          <div className="search-empty" role="alert">
            {t('search.failed')}
            <button type="button" onClick={() => setRetry((value) => value + 1)}>
              {t('search.retry')}
            </button>
          </div>
        ) : !rows.length ? (
          <div className="search-empty" role="status">
            <Search size={28} />
            {query.trim() ? t('search.noResults') : t('search.noPages')}
          </div>
        ) : (
          groups
            .filter((group) => group.items.length)
            .map((group) => (
              <div key={group.key} role="group" aria-labelledby={`${listId}-${group.key}`}>
                <div className="search-section" id={`${listId}-${group.key}`}>
                  {group.label}
                </div>
                {group.items.map((page) => {
                  const index = rows.findIndex((row) => row.id === page.id);
                  return (
                    <a
                      href={`/${page.id}`}
                      role="option"
                      id={`${listId}-${index}`}
                      aria-selected={index === selected}
                      tabIndex={-1}
                      key={page.id}
                      className={`search-result-item${index === selected ? ' selected' : ''}`}
                      data-search-archived={page.archived ? '' : undefined}
                      onMouseEnter={() => select(index)}
                      onClick={(event) => {
                        if (!event.metaKey && !event.ctrlKey && !event.shiftKey) {
                          event.preventDefault();
                          go(page);
                        }
                      }}
                    >
                      <span className="search-result-icon" aria-hidden="true">
                        {page.icon ? <PageIconMark icon={page.icon} /> :
                          (page.type === 'database' ? (
                            <Table2 size={20} />
                          ) : (
                            <FileText size={20} />
                          ))}
                      </span>
                      <span className="search-result-content">
                        <span className="search-result-name">
                          <Highlight text={page.title || t('common.untitled')} query={query} />
                          {page.archived && <Archive className="search-archive-icon" size={13} role="img"
                            aria-label={t('search.archived')}><title>{t('search.archived')}</title></Archive>}
                        </span>
                        <span className="search-result-path">{page.path || workspace.name}</span>
                        {page.snippet && (
                          <span className="search-result-snippet">
                            <Highlight text={page.snippet} query={query} />
                          </span>
                        )}
                      </span>
                      <time
                        className="search-result-time"
                        dateTime={new Date(page.updatedAt).toISOString()}
                        title={new Date(page.updatedAt).toLocaleString(locale)}
                      >
                        {editedTime(page.updatedAt, Date.now(), locale)}
                      </time>
                    </a>
                  );
                })}
              </div>
            ))
        )}
      </div>
      <footer className="search-footer" id={descriptionId}>
        <span aria-live="polite">
          {loading
            ? t('search.loading')
            : current?.error
              ? ''
              : t('search.count', { count: rows.length, more: response?.hasMore ? '+' : '' })}
        </span>
        <span>
          <kbd>↑↓</kbd> {t('search.navigate')} <kbd>↵</kbd> {t('search.open')} <kbd>esc</kbd>{' '}
          {t('search.close')}
        </span>
      </footer>
    </dialog>,
    document.body,
  );
}

export function SearchDialog({ open, onClose }: Props) {
  return open ? <SearchPanel onClose={onClose} /> : null;
}
