import { useRef, useState, type KeyboardEvent } from 'react';
import { ArrowLeft, ArrowRight, CircleDashed, House, Pencil, Plus, Trash2 } from 'lucide-react';
import { SIDEBAR_NAME_LIMIT, SIDEBAR_TAB_LIMIT } from '../../../worker/src/lib/sidebar-types';
import { useSidebarLayout } from '../hooks/useSidebarLayout';
import { useI18n } from '../i18n';
import { PageActionMenu } from './PageActionMenu';
import { SidebarSettingsDialog } from './SidebarSettingsDialog';
import './sidebar-tabs.css';

export function SidebarTabsBar() {
  const { t } = useI18n();
  const layout = useSidebarLayout();
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const [editor, setEditor] = useState<{ id: string; name: string }>();
  const [removal, setRemoval] = useState<{ id: string; name: string }>();
  const [customizing, setCustomizing] = useState(false);
  if (!layout) return null;
  const { active, tabs, ready, saving, readFailed, error, select, change, refresh } = layout;
  const custom = active.id !== 'home';
  const position = tabs.findIndex(({ id }) => id === active.id);

  const add = async () => {
    const id = crypto.randomUUID();
    const name = t('sidebar.layout.newTab');
    if (await change({ type: 'tab.add', id, name })) {
      select(id);
      setEditor({ id, name });
    }
  };

  const rename = async () => {
    const name = editor?.name.trim();
    if (editor && name && await change({ type: 'tab.rename', id: editor.id, name })) setEditor(undefined);
  };

  const remove = async () => {
    if (removal && await change({ type: 'tab.delete', id: removal.id })) {
      setRemoval(undefined);
      select('home');
      refs.current.get('home')?.focus();
    }
  };

  const chooseByKey = (event: KeyboardEvent, index: number) => {
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const step = event.key === 'ArrowLeft' ? (rtl ? 1 : -1) : event.key === 'ArrowRight' ? (rtl ? -1 : 1) : 0;
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) :
      step ? tabs[(index + step + tabs.length) % tabs.length] : undefined;
    if (!next) return;
    event.preventDefault();
    select(next.id);
    refs.current.get(next.id)?.focus();
  };

  return <div className="sidebar-tabs-area" data-sidebar-tabs="">
    <div className="sidebar-tabs-line">
      <div className="sidebar-tabs" role="tablist" aria-label={t('sidebar.layout.tabs')}>
        {tabs.map((tab, index) => {
          const label = tab.id === 'home' ? t('sidebar.home') : tab.name || t('sidebar.layout.newTab');
          const Icon = tab.id === 'home' ? House : CircleDashed;
          return <button key={tab.id} type="button" id={`workspace-side-tab-${tab.id}`} role="tab"
            data-sidebar-tab={tab.id} aria-label={label} aria-selected={active.id === tab.id}
            aria-controls="workspace-side-tab-panel" tabIndex={active.id === tab.id ? 0 : -1} title={label}
            ref={(element) => { if (element) refs.current.set(tab.id, element); else refs.current.delete(tab.id); }}
            onClick={() => active.id === tab.id ? setCustomizing((value) => !value) : select(tab.id)}
            onContextMenu={(event) => { event.preventDefault(); select(tab.id); setCustomizing(true); }}
            onKeyDown={(event) => chooseByKey(event, index)}>
            <Icon size={15} aria-hidden="true" />
            <span>{label}</span>
          </button>;
        })}
      </div>
      {ready && customizing && tabs.length < SIDEBAR_TAB_LIMIT && <button type="button" className="sidebar-tab-add" data-sidebar-tab-add=""
        aria-label={t('sidebar.layout.addTab')} title={t('sidebar.layout.addTab')} disabled={saving}
        onClick={() => void add()}><Plus size={16} aria-hidden="true" /></button>}
      {ready && custom && customizing && <span data-sidebar-tab-settings=""><PageActionMenu label={t('sidebar.layout.tabSettings')} groups={[[
        { id: 'tab-rename', label: t('sidebar.layout.renameTab'), icon: <Pencil size={15} />, disabled: saving,
          run: () => setEditor({ id: active.id, name: active.name ?? '' }) },
        { id: 'tab-left', label: t('dbx.viewMenu.moveLeft'), icon: <ArrowLeft size={15} />, disabled: saving || position <= 1,
          run: () => void change({ type: 'tab.move', id: active.id, beforeId: tabs[position - 1]?.id ?? null }) },
        { id: 'tab-right', label: t('dbx.viewMenu.moveRight'), icon: <ArrowRight size={15} />, disabled: saving || position >= tabs.length - 1,
          run: () => void change({ type: 'tab.move', id: active.id, beforeId: tabs[position + 2]?.id ?? null }) },
      ], [{ id: 'tab-remove', label: t('sidebar.layout.removeTab'), icon: <Trash2 size={15} />, danger: true, disabled: saving,
        run: () => setRemoval({ id: active.id, name: active.name ?? '' }) }]]} /></span>}
    </div>
    {error && <p className="sidebar-tabs-status" role="alert">{error}</p>}
    {readFailed && <button type="button" className="sidebar-tabs-status sidebar-tabs-retry" onClick={() => void refresh()}>
      {t('sidebar.layout.reload')}
    </button>}
    {editor && <SidebarSettingsDialog title={t('sidebar.layout.renameTab')} busy={saving}
      onClose={() => setEditor(undefined)} onSubmit={() => void rename()}
      action={<button type="submit" className="modal-btn primary" data-sidebar-tab-save="" disabled={saving || !editor.name.trim()}>
        {t('dbx.save')}
      </button>}>
      <label>{t('sidebar.layout.tabName')}<input className="modal-input" data-sidebar-tab-name="" maxLength={SIDEBAR_NAME_LIMIT}
        required value={editor.name} onChange={(event) => setEditor({ ...editor, name: event.currentTarget.value })} /></label>
      {error && <p role="alert">{error}</p>}
    </SidebarSettingsDialog>}
    {removal && <SidebarSettingsDialog title={t('sidebar.layout.removeTab')} busy={saving}
      onClose={() => setRemoval(undefined)} onSubmit={() => void remove()}
      action={<button type="submit" className="modal-btn danger" disabled={saving}>{t('sidebar.layout.removeTab')}</button>}>
      <p>{t('sidebar.layout.removeTabConfirm', { name: removal.name })}</p>
      {error && <p role="alert">{error}</p>}
    </SidebarSettingsDialog>}
  </div>;
}
