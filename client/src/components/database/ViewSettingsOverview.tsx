import {
  Archive, ArrowDownUp, CalendarDays, ChartColumnIncreasing, ChartGantt, ChevronRight, Columns3,
  ClipboardList, Database, Eye, LayoutDashboard, LayoutGrid, Link2, List, ListFilter, ListTree, LockKeyhole, LockKeyholeOpen, Map as MapIcon, Newspaper, PaintRoller, Table2, Workflow,
} from 'lucide-react';
import { filterConditions } from '../../../../worker/src/lib/database-filters';
import { useI18n } from '../../i18n';
import type { DbData, DbView } from '../../lib/api';

const viewIcons = { table: Table2, board: Columns3, gallery: LayoutGrid, list: List, calendar: CalendarDays,
  timeline: ChartGantt, chart: ChartColumnIncreasing, map: MapIcon, feed: Newspaper, dashboard: LayoutDashboard, form: ClipboardList };
const viewSections = [
  { id: 'layout', Icon: LayoutGrid },
  { id: 'properties', Icon: Eye },
  { id: 'filters', Icon: ListFilter },
  { id: 'sorts', Icon: ArrowDownUp },
  { id: 'group.settings', Icon: Columns3 },
  { id: 'color.settings', Icon: PaintRoller },
  { id: 'timeline.tableColumns', Icon: Table2 },
];
const sourceSections = [
  { id: 'editProperties', Icon: List },
  { id: 'subItems.settings', Icon: ListTree },
  { id: 'dependencies.settings', Icon: Workflow },
];

export interface ViewSettingsLock<Result = void> {
  locked: boolean;
  blocked: boolean;
  onChange?: (scope: 'everyone' | 'personal', locked: boolean) => Result;
}

export function ViewSettingsOverview({ data, draft, sections, readOnly, busy, copied,
  onName, onSection, onCopy, onArchive, onManageSources, databaseLock }: {
  data: DbData;
  draft: DbView;
  sections: string[];
  readOnly: boolean;
  busy: boolean;
  copied: boolean;
  onName: (name: string) => void;
  onSection: (section: string) => void;
  onCopy?: () => void;
  onArchive?: () => void;
  onManageSources?: () => void;
  databaseLock?: ViewSettingsLock;
}) {
  const { t } = useI18n();
  const ViewIcon = viewIcons[draft.type];
  const changeLock = databaseLock?.onChange;
  const summaries: Record<string, string | number> = {
    layout: t(`dbx.layout.${draft.type}`),
    properties: data.schema.properties.filter(({ id, type }) =>
      !draft.hiddenProperties.includes(id) && (draft.type !== 'feed' || type !== 'title')).length,
    filters: filterConditions(draft.filters).length || '',
    sorts: draft.sorts.length || '',
    'group.settings': data.schema.properties.find(({ id }) => id === draft.groupBy)?.name ?? '',
  };
  const rows = (items: typeof viewSections) => items.filter(({ id }) => sections.includes(id)).map(({ id, Icon }) => {
    const label = t(id === 'properties' ? 'dbx.viewPanel.propertyVisibility' : `dbx.${id}`);
    return <button key={id} type="button" className="qdb-view-panel-row" data-view-settings-section={id}
      aria-label={label} aria-description={summaries[id] === undefined ? undefined : String(summaries[id])}
      disabled={busy} onClick={() => onSection(id)}>
      <Icon size={17} aria-hidden="true" />
      <span>{label}</span>
      {summaries[id] !== undefined && <small>{summaries[id]}</small>}
      <ChevronRight size={14} aria-hidden="true" />
    </button>;
  });

  return <>
    <div className="qdb-view-panel-name">
      <ViewIcon size={18} aria-hidden="true" />
      <input aria-label={t('dbx.viewName')} placeholder={t('dbx.viewName')} value={draft.name}
        disabled={readOnly || busy} onChange={(event) => onName(event.currentTarget.value)} />
    </div>
    <nav className="qdb-view-panel-group" aria-label={t('dbx.viewSettings')}>
      {rows(viewSections)}
      {onCopy && <button type="button" className="qdb-view-panel-row" disabled={busy} onClick={onCopy}>
        <Link2 size={17} aria-hidden="true" /><span>{t('dbx.viewMenu.copyLink')}</span>
      </button>}
      {copied && <p className="qdb-view-panel-feedback" role="status">{t('dbx.viewMenu.copied')}</p>}
    </nav>
    <section className="qdb-view-panel-group" aria-label={t('dbx.viewPanel.sourceSettings')}>
      <h3>{t('dbx.viewPanel.sourceSettings')}</h3>
      <div className="qdb-view-panel-row qdb-view-panel-source">
        <Database size={17} aria-hidden="true" /><span>{t('dbx.viewPanel.database')}</span>
        <small>{data.title || t('sidebar.untitledDatabase')}</small>
      </div>
      {rows(sourceSections)}
      {onArchive && <button type="button" className="qdb-view-panel-row" data-database-view-archived=""
        disabled={busy} onClick={onArchive}>
        <Archive size={17} aria-hidden="true" /><span>{t('page.archive.viewDatabase')}</span>
      </button>}
      {onManageSources && <button type="button" className="qdb-view-panel-row" disabled={busy} onClick={onManageSources}>
        <Database size={17} aria-hidden="true" /><span>{t('dbx.dataSources.manage')}</span><ChevronRight size={14} aria-hidden="true" />
      </button>}
      {databaseLock?.locked && <div className="qdb-view-panel-row qdb-view-panel-source" data-database-lock-status="">
        <LockKeyhole size={17} aria-hidden="true" /><span>{t('dbx.databaseLocked')}</span>
      </div>}
      {databaseLock?.locked ? changeLock && <>
        <button type="button" className="qdb-view-panel-row" disabled={busy}
          onClick={() => changeLock('personal', !databaseLock.blocked)}>
          <LockKeyhole size={17} aria-hidden="true" />
          <span>{t(databaseLock.blocked ? 'dbx.unlockForMe' : 'dbx.relockDatabase')}</span>
        </button>
        <button type="button" className="qdb-view-panel-row" disabled={busy} onClick={() => changeLock('everyone', false)}>
          <LockKeyholeOpen size={17} aria-hidden="true" /><span>{t('dbx.unlockForEveryone')}</span>
        </button>
      </> : changeLock && <button type="button" className="qdb-view-panel-row" disabled={busy}
        onClick={() => changeLock('everyone', true)}>
        <LockKeyhole size={17} aria-hidden="true" /><span>{t('dbx.lockDatabase')}</span>
      </button>}
    </section>
  </>;
}
