import { useEffect, useId, useRef, useState } from 'react';
import { Archive, ChevronDown, ChevronRight, FileText, Search, SlidersHorizontal, Table2 } from 'lucide-react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { librarySections, type LibrarySection, type SidebarLibrarySection } from '../../../worker/src/lib/library-types';
import { useAppContext } from '../App';
import type { LibraryState } from '../hooks/useLibrary';
import { useI18n } from '../i18n';
import { type Page, type TreeNode, removeLibraryFavorites } from '../lib/api';
import { normalizeSearch } from '../lib/searchText';
import { useWorkspaces } from '../workspaces';
import { WorkspaceNavigationButton } from './WorkspaceNavigation';
import './library.css';

const workspaceSections = ['teamspaces', 'favorites', 'shared', 'private'] as const satisfies readonly SidebarLibrarySection[];
const favoriteLimits = [5, 10, 15, 20, 50];
const libraryPath = (section: LibrarySection) => `/library/${section}`;
const lastViewKey = (userId: string, workspaceId: string) => `quilt.library.view:${userId}:${workspaceId}`;

function readLastView(userId: string, workspaceId: string) {
  try {
    return localStorage.getItem(lastViewKey(userId, workspaceId));
  } catch {
    return null;
  }
}

function saveLastView(userId: string, workspaceId: string, view: LibrarySection) {
  try {
    localStorage.setItem(lastViewKey(userId, workspaceId), view);
  } catch {
    // Library remains navigable when browser storage is disabled.
  }
}

function PageIcon({ page }: { page: Page }) {
  return <span className="library-page-icon" aria-hidden="true">{!page.wrappedKey && page.icon
    ? page.icon : page.type === 'database' ? <Table2 size={17} /> : <FileText size={17} />}</span>;
}

interface LibraryTrees { personal: TreeNode[]; shared: TreeNode[]; teams: Record<string, TreeNode[]> }
interface LibraryEntry { page: Page; depth: number; expandable?: boolean }
interface LibraryGroup { id: string; label?: string; expandable?: boolean; defaultOpen?: boolean; entries: LibraryEntry[] }

function entry(page: Page): LibraryEntry { return { page, depth: 0 }; }

function LibraryView({ section, includeArchived, onArchiveChange, library, pagesLoading, trees }: {
  section: LibrarySection;
  includeArchived: boolean;
  onArchiveChange: (enabled: boolean) => void;
  library: LibraryState;
  pagesLoading: boolean;
  trees: LibraryTrees;
}) {
  const { pages, teams, favorites, refreshPages } = useAppContext();
  const { active: workspace } = useWorkspaces();
  const { t, locale } = useI18n();
  const [query, setQuery] = useState('');
  const [type, setType] = useState('');
  const [sort, setSort] = useState('default');
  const [showDate, setShowDate] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const settingsId = useId();
  const settingsButton = useRef<HTMLButtonElement>(null);
  const isRecent = section === 'recents';
  const isTeamspace = section === 'teamspaces';
  const canSort = !isRecent && !isTeamspace;
  const isFavorite = section === 'favorites';
  const preference = library.data?.preferences;
  const recent = new Map(library.data?.recent.map(({ id, at }) => [id, at]));
  const teamLabel = (team: (typeof teams)[number]) => team.isDefault ? t('workspace.sharedPages') : team.name;
  const pageTitle = (page: Page) => page.wrappedKey ? t('workspace.content.protectedPage') :
    page.title || t(page.type === 'database' ? 'sidebar.untitledDatabase' : 'common.untitled');
  const terms = normalizeSearch(query).split(' ').filter(Boolean);
  const matches = (title: string) => {
    const normalized = normalizeSearch(title);
    return terms.every((term) => normalized.includes(term));
  };
  const order = <T extends Page>(items: T[]) => {
    if (sort === 'name') return items.sort((a, b) => pageTitle(a).localeCompare(pageTitle(b), locale));
    if (sort === 'edited' || (sort === 'default' && (section === 'private' || section === 'shared')))
      return items.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    if (sort === 'created') return items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return items;
  };
  const available = Object.values(pages).filter((page) =>
    (includeArchived || !page.archived) && (!type || page.type === type),
  );
  const byId = new Map(available.map((page) => [page.id, page]));
  const listById = (ids: Iterable<string>) => Array.from(ids).flatMap((id) => {
    const page = byId.get(id);
    return page ? [page] : [];
  });
  const filtered = !!type || terms.length > 0;
  const showTree = (nodes: TreeNode[], depth = 0): LibraryEntry[] => order(nodes.filter(({ archived }) => includeArchived || !archived))
    .flatMap((node) => {
      // A database's records belong to its database view, not its page outline.
      const children = node.type === 'database' ? [] : node.children;
      if (filtered && !isTeamspace) {
        return [...(byId.has(node.id) && matches(pageTitle(node)) ? [entry(node)] : []), ...showTree(children)];
      }
      const expandable = children.some(({ archived }) => includeArchived || !archived);
      return [{ page: node, depth, expandable }, ...(expandable && expanded[node.id] ? showTree(children, depth + 1) : [])];
    });
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
  let groups: LibraryGroup[];
  if (isTeamspace) {
    groups = teams.flatMap((team) => {
      const name = teamLabel(team);
      return matches(name) ? [{ id: team.id, label: name, expandable: true, entries: showTree(trees.teams[team.id] ?? []) }] : [];
    });
  } else if (isRecent) {
    const currentDay = new Date();
    const previousDay = new Date(currentDay);
    previousDay.setDate(currentDay.getDate() - 1);
    const days = new Map<string, LibraryGroup>();
    for (const page of listById(recent.keys())) {
      if (!matches(pageTitle(page))) continue;
      const date = new Date(recent.get(page.id)!);
      const day = date.toDateString();
      const today = day === currentDay.toDateString();
      const yesterday = day === previousDay.toDateString();
      const group = days.get(day) ?? { id: day, expandable: true, defaultOpen: today || yesterday || filtered,
        label: today ? t('library.today') : yesterday ? t('library.yesterday') : dateFormat.format(date), entries: [] };
      group.entries.push(entry(page));
      days.set(day, group);
    }
    groups = [...days.values()];
  } else if (isFavorite) {
    groups = [{ id: section, entries: order(listById(favorites).filter((page) => matches(pageTitle(page)))).map(entry) }];
  } else {
    const entries = showTree(section === 'private' ? trees.personal : trees.shared);
    groups = [{ id: section, entries }];
  }
  const selectedIds = groups.flatMap(({ entries }) => entries.filter(({ page }) => selected.has(page.id)).map(({ page }) => page.id));
  const busyLoading = pagesLoading || (isRecent && !library.data && !library.failed);
  const unavailable = isRecent && library.failed && !library.data;

  const updatePreferences = async (patch: Parameters<LibraryState['save']>[0]) => {
    setBusy(true);
    setError('');
    try {
      await library.save(patch);
    } catch {
      setError(t('library.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const unfavorite = async () => {
    if (busy || !selectedIds.length) return;
    setBusy(true);
    setError('');
    try {
      for (let offset = 0; offset < selectedIds.length; offset += 200)
        await removeLibraryFavorites(workspace.id, selectedIds.slice(offset, offset + 200));
      setSelected(new Set());
    } catch {
      setError(t('library.saveFailed'));
    } finally {
      await refreshPages();
      setBusy(false);
    }
  };

  return <div className="library-content" aria-busy={busyLoading || undefined} onKeyDown={(event) => {
    if (event.key === 'Escape' && showSettings) {
      setShowSettings(false);
      settingsButton.current?.focus();
    }
  }}>
    <div className="library-controls">
      <label className="library-query">
        <Search size={16} aria-hidden="true" />
        <input data-library-query="" type="search" aria-label={t('library.search')} placeholder={t('library.search')}
          value={query} maxLength={150} onChange={(event) => setQuery(event.currentTarget.value)} />
      </label>
      {!isTeamspace && <select className="library-control" aria-label={t('search.type')} value={type}
        onChange={(event) => setType(event.currentTarget.value)}>
        <option value="">{t('search.allTypes')}</option>
        <option value="doc">{t('search.documents')}</option>
        <option value="database">{t('search.databases')}</option>
      </select>}
      {canSort && <select className="library-control" aria-label={t('search.sort')} value={sort}
        onChange={(event) => setSort(event.currentTarget.value)}>
        <option value="default">{t('library.sortDefault')}</option>
        <option value="name">{t('library.name')}</option>
        <option value="edited">{t('search.editedNewest')}</option>
        <option value="created">{t('search.createdNewest')}</option>
      </select>}
      <button type="button" className="library-control library-settings-button" data-library-settings=""
        ref={settingsButton}
        aria-expanded={showSettings} aria-controls={showSettings ? settingsId : undefined}
        onClick={() => setShowSettings((value) => !value)}><SlidersHorizontal size={16} aria-hidden="true" />
        {t('library.settings')}
      </button>
    </div>
    {showSettings && <section id={settingsId} className="library-settings" aria-label={t('library.settings')}>
      {!isRecent && <label><input type="checkbox" data-library-include-archived="" checked={includeArchived}
        onChange={(event) => onArchiveChange(event.currentTarget.checked)} />{t('library.includeArchived')}</label>}
      {!isTeamspace && <label><input type="checkbox" checked={showDate}
        onChange={(event) => setShowDate(event.currentTarget.checked)} />{t(isRecent ? 'library.lastViewed' : 'search.edited')}</label>}
      {workspace.role !== 'guest' && <fieldset disabled={busy || !preference}>
        <legend>{t('library.sidebar')}</legend>
        {workspaceSections.map((key) => <label key={key}>
          <input type="checkbox" data-library-sidebar-section={key} checked={preference?.sidebarSections?.[key] !== false}
            onChange={(event) => void updatePreferences({ sidebarSections: { [key]: event.currentTarget.checked } })} />
          {t(`library.${key}`)}
        </label>)}
        <label>{t('library.favoriteLimit')}
          <select className="library-control" data-library-favorite-limit="" value={preference?.favoriteLimit ?? 0}
            onChange={(event) => void updatePreferences({ favoriteLimit: Number(event.currentTarget.value) })}>
            <option value={0}>{t('trash.filterAll')}</option>
            {favoriteLimits.map((limit) => <option key={limit} value={limit}>{limit}</option>)}
            {!!preference?.favoriteLimit && !favoriteLimits.includes(preference.favoriteLimit) &&
              <option value={preference.favoriteLimit}>{preference.favoriteLimit}</option>}
          </select>
        </label>
      </fieldset>}
      {library.failed && !unavailable && <button type="button" className="library-control" onClick={() => void library.refresh()}>
        {t('library.retrySettings')}
      </button>}
    </section>}
    {selectedIds.length > 0 && <div className="library-selection">
      <span role="status">{t('library.selected', { count: selectedIds.length })}</span>
      <button className="library-control" type="button" data-library-remove-favorites="" disabled={busy}
        onClick={() => void unfavorite()}>{t('page.actions.removeFavorite')}</button>
    </div>}
    {error && <p className="library-feedback" role="alert">{error}</p>}
    {busyLoading ? <p className="library-feedback" role="status">{t('common.loading')}</p> : unavailable ?
      <p className="library-feedback" role="alert">{t('library.loadFailed')} <button type="button" className="library-control"
        onClick={() => void library.refresh()}>{t('search.retry')}</button></p> :
      groups.some(({ label, entries }) => label || entries.length) ? groups.map(({ id, label, expandable, defaultOpen, entries }) => {
        const open = !expandable || (expanded[id] ?? defaultOpen ?? false);
        return <section key={id} className="library-group" aria-label={label || t(`library.${section}`)}>
          {label && <h2><button type="button" className="library-group-button" aria-expanded={open}
            data-library-teamspace={isTeamspace ? id : undefined}
            onClick={() => setExpanded((previous) => ({ ...previous, [id]: !open }))}>
            {open ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}{label}
          </button></h2>}
          {open && (entries.length ? <table className="library-table">
            <thead><tr>{isFavorite && <th scope="col" className="library-check-column">
                <input type="checkbox" aria-label={t('library.selection')} disabled={busy}
                  checked={selectedIds.length === entries.length} ref={(element) => {
                    if (element) element.indeterminate = selectedIds.length > 0 && selectedIds.length < entries.length;
                  }} onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    setSelected((current) => {
                      const next = new Set(current);
                      for (const { page } of entries) {
                        if (checked) next.add(page.id);
                        else next.delete(page.id);
                      }
                      return next;
                    });
                  }} />
              </th>}
              <th scope="col">{t('library.name')}</th>
              {showDate && <th scope="col" className="library-date-column">{t(isRecent ? 'library.lastViewed' : 'search.edited')}</th>}
            </tr></thead>
            <tbody>{entries.map(({ page, depth, expandable }) => {
              const title = pageTitle(page);
              const date = new Date(isRecent ? recent.get(page.id) ?? page.updatedAt : page.updatedAt);
              return <tr key={page.id} data-library-row={page.id} data-library-archived={page.archived ? '' : undefined}>
                {isFavorite && <td><input type="checkbox" data-library-select={page.id} disabled={busy}
                  aria-label={t('library.selectPage', { title })} checked={selected.has(page.id)} onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    setSelected((current) => {
                      const next = new Set(current);
                      if (checked) next.add(page.id);
                      else next.delete(page.id);
                      return next;
                    });
                  }} /></td>}
                <td><div className="library-name-cell" style={{ paddingInlineStart: Math.min(depth, 12) * 16 }}>
                  {expandable && <button type="button" className="library-row-expand" data-library-expand={page.id}
                    aria-expanded={!!expanded[page.id]} aria-label={t('library.expandPage', { title })}
                    onClick={() => setExpanded((previous) => ({ ...previous, [page.id]: !previous[page.id] }))}>
                    {expanded[page.id] ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}
                  </button>}
                  <Link to={`/${encodeURIComponent(page.id)}`} className="library-page-link">
                  <PageIcon page={page} /><span>{title}</span>
                  {page.archived && <Archive className="search-archive-icon" size={14} role="img" aria-label={t('search.archived')}>
                    <title>{t('search.archived')}</title>
                  </Archive>}
                </Link></div></td>
                {showDate && <td className="library-date-column">{Number.isFinite(date.getTime()) &&
                  <time dateTime={date.toISOString()}>{dateFormat.format(date)}</time>}</td>}
              </tr>;
            })}</tbody>
          </table> : <p className="library-feedback">{t(terms.length ? 'search.noResults' : 'library.empty')}</p>
          )}
        </section>;
      }) : <p className="library-feedback" role="status">{t(terms.length ? 'search.noResults' : 'library.empty')}</p>}
  </div>;
}

export function LibraryPage({ library, pagesLoading, trees }: { library: LibraryState; pagesLoading: boolean; trees: LibraryTrees }) {
  const { user, teams } = useAppContext();
  const { active: workspace } = useWorkspaces();
  const { t } = useI18n();
  const { refresh } = library;
  const { libraryView } = useParams();
  const [search] = useSearchParams();
  const [archiveBySection, setArchiveBySection] = useState<Partial<Record<LibrarySection, boolean>>>({});
  const sections = workspace.role === 'guest' ? librarySections.filter((view) => view !== 'teamspaces' && view !== 'private') : librarySections;
  const view = libraryView ?? search.get('view');
  const requested = sections.find((item) => item === view);
  const preferred = user ? readLastView(user.id, workspace.id) : null;
  const defaultView = workspace.role === 'guest' ? 'shared' : teams.length ? 'teamspaces' : 'recents';
  const section = requested ?? sections.find((item) => item === preferred) ?? defaultView;

  useEffect(() => {
    if (user && (requested || !pagesLoading)) saveLastView(user.id, workspace.id, section);
  }, [user, workspace.id, section, requested, pagesLoading]);
  useEffect(() => { void refresh(); }, [refresh]);

  return <section className="library-screen" data-library="">
    <header className="library-header"><WorkspaceNavigationButton /><h1>{t('library.title')}</h1></header>
    <nav className="library-sections" aria-label={t('library.title')}>
      {sections.map((item) => <Link key={item} to={libraryPath(item)} data-library-view={item}
        aria-current={section === item ? 'page' : undefined}>{t(`library.${item}`)}</Link>)}
    </nav>
    <LibraryView key={section} section={section} library={library} pagesLoading={pagesLoading} trees={trees}
      includeArchived={section === 'recents' || !!archiveBySection[section]}
      onArchiveChange={(enabled) => setArchiveBySection((previous) => ({ ...previous, [section]: enabled }))} />
  </section>;
}
