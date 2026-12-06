import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight, Plus, Settings2, Trash2, X } from 'lucide-react';
import { DATABASE_FORM_QUESTION_TYPES } from '../../../../worker/src/lib/database-form';
import type { DbFormPropertyType, DbProperty } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import { DatabaseViewActionDialog } from './DatabaseViewActionDialog';

type SettingsPage = 'main' | 'questions' | 'submit';

export function DatabaseFormSettings({ name, initialOpen, hidden, available, onRename, onAddExisting, onCreateQuestion, onDelete, children }: {
  name: string;
  initialOpen?: boolean;
  hidden: boolean;
  available: Pick<DbProperty, 'id' | 'name'>[];
  onRename: (name: string) => Promise<unknown>;
  onAddExisting: (id: string) => void;
  onCreateQuestion: (type: DbFormPropertyType) => void;
  onDelete?: () => Promise<void>;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [page, setPage] = useState<SettingsPage>('main');
  const [nameDraft, setNameDraft] = useState<string>();
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const title = t(page === 'main' ? 'dbx.form.settings' : page === 'questions' ? 'dbx.form.questionTypes' : 'dbx.form.submitScreen');

  useLayoutEffect(() => {
    if (initialOpen && !panel.current?.matches(':popover-open')) panel.current?.showPopover();
  }, [initialOpen]);
  useLayoutEffect(() => {
    if (hidden) panel.current?.hidePopover();
  }, [hidden]);
  useLayoutEffect(() => {
    if (panel.current?.matches(':popover-open')) heading.current?.focus();
  }, [page]);

  function close() {
    panel.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }

  async function rename() {
    if (nameDraft === undefined || renaming) return;
    const next = nameDraft.trim();
    if (!next || next === name) {
      setNameDraft(undefined);
      return;
    }
    setRenaming(true);
    setError('');
    try {
      await onRename(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    } finally {
      setNameDraft(undefined);
      setRenaming(false);
    }
  }

  return <>
    {!hidden && <button ref={trigger} type="button" className="modal-btn" popoverTarget={id} aria-haspopup="dialog">
      <Settings2 size={15} aria-hidden="true" />{t('dbx.form.settings')}
    </button>}
    <div ref={panel} id={id} className="qdb-form-settings-panel" role="dialog" aria-labelledby={`${id}-heading`} popover="auto"
      onBeforeToggle={(event) => {
        if (event.newState === 'closed') {
          setPage('main');
          return;
        }
        if (!trigger.current) return;
        const { right, top, bottom } = trigger.current.getBoundingClientRect();
        const below = window.innerHeight - bottom;
        const openBelow = below >= 300 || below >= top;
        const style = event.currentTarget.style;
        style.left = `clamp(8px, calc(${right}px - min(360px, 100vw - 16px)), calc(100vw - min(360px, 100vw - 16px) - 8px))`;
        style.top = openBelow ? `${bottom + 6}px` : 'auto';
        style.bottom = openBelow ? 'auto' : `${window.innerHeight - top + 6}px`;
        style.maxHeight = `${Math.max(0, (openBelow ? below : top) - 14)}px`;
      }}>
      <header className="qdb-form-settings-heading">
        {page !== 'main' && <button type="button" className="modal-btn" aria-label={t('dbx.form.settingsBack')}
          onClick={() => setPage('main')}><ArrowLeft size={15} aria-hidden="true" /></button>}
        <h2 ref={heading} id={`${id}-heading`} tabIndex={-1}>{title}</h2>
        <button type="button" className="modal-btn" aria-label={t('dbx.close')} onClick={close}><X size={15} aria-hidden="true" /></button>
      </header>
      {page === 'main' && <div className="qdb-form-settings-body">
        <label className="qdb-form-question">{t('dbx.form.viewName')}
          <input value={nameDraft ?? name} maxLength={100} disabled={renaming} onChange={(event) => setNameDraft(event.target.value)}
            onBlur={() => void rename()} onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur();
            }} />
        </label>
        {error && <p role="alert">{error}</p>}
        <button type="button" className="modal-btn qdb-form-settings-action" onClick={() => setPage('questions')}>
          <Plus size={15} aria-hidden="true" />{t('dbx.form.newQuestionAction')}<ChevronRight size={15} aria-hidden="true" />
        </button>
        <button type="button" className="modal-btn qdb-form-settings-action" onClick={() => setPage('submit')}>
          {t('dbx.form.submitScreen')}<ChevronRight size={15} aria-hidden="true" />
        </button>
        {onDelete && <button type="button" className="modal-btn qdb-form-settings-action qdb-danger" onClick={() => {
          close();
          setConfirmDelete(true);
        }}><Trash2 size={15} aria-hidden="true" />{t('dbx.form.deleteViewConfirm')}</button>}
      </div>}
      {page === 'questions' && <div className="qdb-form-settings-body">
        {!!available.length && <div className="qdb-form-settings-options" role="group" aria-label={t('dbx.form.existingProperties')}>
          <h3>{t('dbx.form.existingProperties')}</h3>
          {available.map(({ id: propertyId, name: propertyName }) => <button key={propertyId} type="button" className="modal-btn"
            onClick={() => { close(); onAddExisting(propertyId); }}>{propertyName}</button>)}
        </div>}
        <div className="qdb-form-settings-options" role="group" aria-label={t('dbx.form.newQuestionAction')}>
          <h3>{t('dbx.form.newQuestionAction')}</h3>
          {DATABASE_FORM_QUESTION_TYPES.map((type) => <button key={type} type="button" className="modal-btn"
            onClick={() => { close(); onCreateQuestion(type); }}>
            {t(type === 'multi_select' ? 'dbx.form.multipleChoice' : `dbx.property.type.${type}`)}
          </button>)}
        </div>
      </div>}
      {page === 'submit' && children}
    </div>
    {confirmDelete && onDelete && <DatabaseViewActionDialog mode="deleteForm" label={name} onConfirm={onDelete}
      onClose={() => setConfirmDelete(false)} />}
  </>;
}
