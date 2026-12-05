import {
  Archive, ArrowDownUp, CalendarDays, ChartColumnIncreasing, ChartGantt, ChevronRight, Columns3,
  Database, Eye, LayoutGrid, Link2, List, ListFilter, ListTree, LockKeyhole, PaintRoller, Table2, Workflow,
} from 'lucide-react';
import { filterConditions } from '../../../../worker/src/lib/database-filters';
import { useI18n } from '../../i18n';
import type { DbData, DbView } from '../../lib/api';

const viewIcons = { table: Table2, board: Columns3, gallery: LayoutGrid, list: List, calendar: CalendarDays,
  timeline: ChartGantt, chart: ChartColumnIncreasing };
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

export function ViewSettingsOverview({ data, draft, sections, readOnly, busy, copied,
  onName, onSection, onCopy, onArchive, onLock }: {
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
  onLock?: () => void;
}) {
  const { t } = useI18n();
  const ViewIcon = viewIcons[draft.type];
  const summaries: Record<string, string | number> = {
    layout: t(`dbx.layout.${draft.type}`),
    properties: data.schema.properties.filter(({ id }) => !draft.hiddenProperties.includes(id)).length,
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
      {onLock && <button type="button" className="qdb-view-panel-row" disabled={busy} onClick={onLock}>
        <LockKeyhole size={17} aria-hidden="true" /><span>{t('dbx.lockDatabase')}</span>
      </button>}
    </section>
  </>;
}
