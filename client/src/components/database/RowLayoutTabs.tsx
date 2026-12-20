import { useContext, useEffect, useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import type { DbData } from '../../lib/api';
import type { DbRowLayoutTab } from '../../../../worker/src/lib/database-types';
import { DatabaseView } from '../DatabaseView';
import { COMMENT_LOCATION_EVENT, type CommentLocationDetail } from './commentLocation';
import { RowCommentContext } from './rowCommentContext';
import './row-layout-tabs.css';

interface Props {
  layout: DbData['rowLayoutTabs'];
  theme: 'light' | 'dark';
  rowContext?: { databaseId: string; rowId: string };
  beforeOpenRow?: () => Promise<boolean>;
  renderProperties?: (heading: HTMLDivElement | null | undefined) => ReactNode;
  renderLinkedView?: (tab: DbRowLayoutTab) => ReactNode;
  children: ReactNode;
}

export function RowLayoutTabs({ layout, theme, rowContext, beforeOpenRow, renderProperties, renderLinkedView, children }: Props) {
  const { t } = useI18n();
  const id = useId();
  const [heading, setHeading] = useState<HTMLDivElement | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const tabs = layout?.enabled ? layout.tabs : undefined;
  const commentPageId = useContext(RowCommentContext)?.pageId;
  useEffect(() => {
    if (!tabs?.length || !commentPageId) return;
    const revealContent = (event: Event) => {
      const { pageId } = (event as CustomEvent<CommentLocationDetail>).detail;
      if (pageId === commentPageId) setSelected(null);
    };
    document.addEventListener(COMMENT_LOCATION_EVENT, revealContent);
    return () => document.removeEventListener(COMMENT_LOCATION_EVENT, revealContent);
  }, [tabs, commentPageId]);
  const active = tabs?.find((tab) => tab.id === selected);
  const entries = tabs && [
    { id: null, name: t('dbx.row.tabs.content') },
    ...tabs,
  ];
  const tabId = (index: number) => `${id}-tab-${index}`;
  const panelId = (index: number) => `${id}-panel-${index}`;
  const activeIndex = active && tabs ? tabs.indexOf(active) + 1 : 0;
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!entries || event.altKey || event.ctrlKey || event.metaKey) return;
    let next: number;
    switch (event.key) {
      case 'ArrowLeft':
        next = (index + entries.length - 1) % entries.length;
        break;
      case 'ArrowRight':
        next = (index + 1) % entries.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = entries.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    setSelected(entries[next].id);
    document.getElementById(tabId(next))?.focus();
  };
  const renderTab = (tab: DbRowLayoutTab) => {
    if (renderLinkedView) return renderLinkedView(tab);
    if (tab.relationPropertyId && !rowContext)
      return <p role="status">{t('dbx.row.tabs.unavailable')}</p>;
    return (
      <DatabaseView
        pageId={tab.sourceId}
        fixedViewId={tab.viewId}
        rowRelationScope={rowContext && tab.relationPropertyId
          ? { ...rowContext, propertyId: tab.relationPropertyId }
          : undefined}
        embedded
        theme={theme}
        beforeOpenRow={beforeOpenRow}
      />
    );
  };

  return (
    <div className="qdb-row-tab-layout" data-row-layout-tabs={entries ? '' : undefined}>
      {entries && renderProperties && <div ref={setHeading} className="qdb-row-tab-heading" />}
      {entries && (
        <div className="qdb-row-tab-list" role="tablist" aria-label={t('dbx.row.tabs.label')}>
          {entries.map((entry, index) => (
            <button
              key={entry.id === null ? 'content' : `view:${entry.id}`}
              id={tabId(index)}
              type="button"
              role="tab"
              aria-selected={index === activeIndex}
              aria-controls={panelId(index)}
              tabIndex={index === activeIndex ? 0 : -1}
              onClick={() => setSelected(entry.id)}
              onKeyDown={(event) => onTabKey(event, index)}
            >
              {entry.name}
            </button>
          ))}
        </div>
      )}
      <div
        id={entries ? panelId(0) : undefined}
        role={entries ? 'tabpanel' : undefined}
        aria-labelledby={entries ? tabId(0) : undefined}
        tabIndex={entries ? 0 : undefined}
        hidden={!!active}
      >
        {renderProperties?.(entries ? heading : undefined)}
        {children}
      </div>
      {tabs?.map((tab, index) => (
        <div
          key={tab.id}
          id={panelId(index + 1)}
          role="tabpanel"
          aria-labelledby={tabId(index + 1)}
          tabIndex={0}
          hidden={active !== tab}
        >
          {active === tab && renderTab(tab)}
        </div>
      ))}
    </div>
  );
}
