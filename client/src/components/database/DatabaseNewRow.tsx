import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, FileText, MoreHorizontal, Plus } from 'lucide-react';
import type {
  DbData,
  DbMutation,
  DbTemplate,
  DbView,
} from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import './database-templates.css';

type TemplateMenuMutation = Extract<
  DbMutation,
  { type: 'template.default' | 'template.duplicate' | 'template.delete' }
>;

interface Props {
  data: DbData;
  view: DbView;
  onCreate: (templateId?: string | null) => void;
  onEdit?: (template?: DbTemplate) => void;
  onRepeat?: (template: DbTemplate) => void;
  onMutate?: (action: TemplateMenuMutation) => void;
}

export function DatabaseNewRow({ data, view, onCreate, onEdit, onRepeat, onMutate }: Props) {
  const { t } = useI18n();
  const popoverId = useId();
  const dialogTitleId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const defaultDialog = useRef<HTMLDialogElement>(null);
  const defaultCancel = useRef<HTMLButtonElement>(null);
  const [actionsFor, setActionsFor] = useState<string | null>();
  const [deleteId, setDeleteId] = useState<string>();
  const [defaultChoice, setDefaultChoice] = useState<{ id: string | null; name: string }>();
  const canManage = !!onMutate;
  const templates = data.templates ?? [];
  const preferredId =
    view.defaultTemplateId === undefined ? data.defaultTemplateId : view.defaultTemplateId;
  const preferred = templates.find(({ id }) => id === preferredId);
  const emptyName = t('dbx.templates.empty');
  useEffect(() => {
    const dialog = defaultDialog.current;
    if (!dialog || !defaultChoice || !canManage) return;
    const opener = toggle.current;
    dialog.showModal();
    defaultCancel.current?.focus();
    return () => {
      dialog.close();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [defaultChoice, canManage]);
  const action = (change: () => void) => {
    menu.current?.hidePopover();
    change();
  };
  const chooseDefault = (id: string | null, name: string) => action(() => setDefaultChoice({ id, name }));
  const applyDefault = (scope: 'view' | 'database' | 'inherit') => {
    if (!defaultChoice || !onMutate) return;
    onMutate({
      type: 'template.default',
      id: scope === 'inherit' ? null : defaultChoice.id,
      ...(scope !== 'database' && { viewId: view.id }),
      ...(scope === 'inherit' && { inherit: true }),
    });
    setDefaultChoice(undefined);
  };
  const entryActions = (id: string | null, name: string) => onMutate && (
    <button
      type="button"
      className="qdb-template-actions"
      aria-label={t('dbx.templates.actions', { name })}
      aria-expanded={actionsFor === id}
      onClick={() => {
        setActionsFor(actionsFor === id ? undefined : id);
        setDeleteId(undefined);
      }}
    >
      <MoreHorizontal size={16} aria-hidden="true" />
    </button>
  );
  const duplicate = (template: DbTemplate) => {
    const base = t('dbx.templates.copyName', { name: template.name.slice(0, 175) });
    const names = new Set(templates.map(({ name }) => name));
    let name = base;
    for (let index = 2; names.has(name); index++) name = `${base} (${index})`;
    onMutate?.({ type: 'template.duplicate', id: template.id, newId: crypto.randomUUID(), name });
  };

  return (
    <div className="qdb-new-split">
      <button
        className="qdb-primary qdb-template-new-row"
        type="button"
        aria-label={t('dbx.templates.createPage')}
        title={preferred ? t('dbx.templates.useDefault', { name: preferred.name }) : undefined}
        onClick={() => onCreate()}
      >
        <Plus className="qdb-template-new-icon" size={16} aria-hidden="true" />
        <span className="qdb-template-new-label">{t('dbx.templates.createPage')}</span>
      </button>
      {(onEdit || templates.length > 0) && (
        <>
          <button
            type="button"
            className="qdb-template-toggle"
            ref={toggle}
            aria-label={t('dbx.templates.menu')}
            popoverTarget={popoverId}
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>
          <div
            className="qdb-template-menu"
            id={popoverId}
            ref={menu}
            popover="auto"
            role="group"
            aria-label={t('dbx.templates.menu')}
            onBeforeToggle={(event) => {
              if (event.newState !== 'open' || !toggle.current) return;
              const bounds = toggle.current.getBoundingClientRect();
              const style = event.currentTarget.style;
              const below = bounds.bottom + 270 <= innerHeight || bounds.bottom < innerHeight / 2;
              style.top = below ? `${bounds.bottom + 6}px` : 'auto';
              style.bottom = below ? 'auto' : `${innerHeight - bounds.top + 6}px`;
              style.left = `${Math.max(8, Math.min(bounds.right - 286, innerWidth - 294))}px`;
            }}
            onToggle={(event) => {
              if (event.newState === 'closed') {
                setActionsFor(undefined);
                setDeleteId(undefined);
              }
            }}
          >
            <div className="qdb-template-heading">{t('dbx.templates.heading')}</div>
            {!templates.length && <p className="qdb-template-empty-note">{t('dbx.templates.emptyNote')}</p>}
            {templates.map((template) => (
              <div className="qdb-template-entry" key={template.id}>
                <div className="qdb-template-entry-title">
                  <button type="button" onClick={() => action(() => onCreate(template.id))}>
                    <FileText size={15} aria-hidden="true" />
                    <span>{template.name}</span>
                  </button>
                  {preferredId === template.id && (
                    <span className="qdb-template-default">{t('dbx.templates.default')}</span>
                  )}
                  {entryActions(template.id, template.name)}
                </div>
                {actionsFor === template.id && onMutate && (
                  <div className="qdb-template-action-list">
                    {deleteId === template.id ? (
                      <>
                        <p>{t('dbx.templates.deleteDescription', { name: template.name })}</p>
                        <button type="button" onClick={() => setDeleteId(undefined)}>
                          {t('dbx.cancel')}
                        </button>
                        <button
                          type="button"
                          className="qdb-danger"
                          onClick={() =>
                            action(() => onMutate({ type: 'template.delete', id: template.id }))
                          }
                        >
                          {t('dbx.templates.confirmDelete')}
                        </button>
                      </>
                    ) : (
                      <>
                        {onEdit && (
                          <button type="button" onClick={() => action(() => onEdit(template))}>
                            {t('dbx.templates.edit')}
                          </button>
                        )}
                        {onRepeat && (
                          <button type="button" onClick={() => action(() => onRepeat(template))}>
                            {t('dbx.templates.repeat.title')}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => action(() => duplicate(template))}
                        >
                          {t('dbx.templates.duplicate')}
                        </button>
                        <button type="button" onClick={() => chooseDefault(template.id, template.name)}>
                          {t('dbx.templates.setDefault')}
                        </button>
                        <button
                          type="button"
                          className="qdb-danger"
                          onClick={() => setDeleteId(template.id)}
                        >
                          {t('dbx.templates.delete')}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            ))}
            {templates.length > 0 && (
              <div className="qdb-template-entry">
                <div className="qdb-template-entry-title">
                  <button type="button" onClick={() => action(() => onCreate(null))}>
                    <FileText size={15} aria-hidden="true" />
                    <span>{emptyName}</span>
                  </button>
                  {!preferred && <span className="qdb-template-default">{t('dbx.templates.default')}</span>}
                  {entryActions(null, emptyName)}
                </div>
                {actionsFor === null && onMutate && (
                  <div className="qdb-template-action-list">
                    <button type="button" onClick={() => chooseDefault(null, emptyName)}>{t('dbx.templates.setDefault')}</button>
                  </div>
                )}
              </div>
            )}
            {onEdit && (
              <button type="button" className="qdb-template-plain" onClick={() => action(onEdit)}>
                <Plus size={15} aria-hidden="true" />
                {t('dbx.templates.new')}
              </button>
            )}
          </div>
        </>
      )}
      {defaultChoice && canManage && (
        <dialog
          ref={defaultDialog}
          className="qdb-template-scope"
          aria-labelledby={dialogTitleId}
          onCancel={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setDefaultChoice(undefined);
          }}
        >
          <h2 id={dialogTitleId}>{t('dbx.templates.confirmDefault', { name: defaultChoice.name })}</h2>
          <button type="button" onClick={() => applyDefault('database')}>{t('dbx.templates.setDefaultDatabase')}</button>
          <button type="button" onClick={() => applyDefault('view')}>{t('dbx.templates.setDefaultView')}</button>
          {view.defaultTemplateId !== undefined && (
            <button type="button" onClick={() => applyDefault('inherit')}>{t('dbx.templates.inheritDefault')}</button>
          )}
          <button ref={defaultCancel} type="button" onClick={() => setDefaultChoice(undefined)}>{t('dbx.cancel')}</button>
        </dialog>
      )}
    </div>
  );
}
