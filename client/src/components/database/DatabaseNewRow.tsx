import { useId, useRef, useState } from 'react';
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
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [actionsFor, setActionsFor] = useState<string>();
  const [deleteId, setDeleteId] = useState<string>();
  const templates = data.templates ?? [];
  const preferredId =
    view.defaultTemplateId === undefined ? data.defaultTemplateId : view.defaultTemplateId;
  const preferred = templates.find(({ id }) => id === preferredId);
  const action = (change: () => void) => {
    menu.current?.hidePopover();
    change();
  };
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
        title={preferred ? t('dbx.templates.useDefault', { name: preferred.name }) : undefined}
        onClick={() => onCreate()}
      >
        <Plus size={14} aria-hidden="true" />
        {t('dbx.newRow')}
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
            <button
              type="button"
              className="qdb-template-plain"
              onClick={() => action(() => onCreate(null))}
            >
              <FileText size={15} aria-hidden="true" />
              {t('dbx.templates.empty')}
            </button>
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
                  {onMutate && (
                    <button
                      type="button"
                      className="qdb-template-actions"
                      aria-label={t('dbx.templates.actions', { name: template.name })}
                      aria-expanded={actionsFor === template.id}
                      onClick={() => {
                        setActionsFor(actionsFor === template.id ? undefined : template.id);
                        setDeleteId(undefined);
                      }}
                    >
                      <MoreHorizontal size={16} aria-hidden="true" />
                    </button>
                  )}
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
                        <button
                          type="button"
                          onClick={() =>
                            action(() =>
                              onMutate({
                                type: 'template.default',
                                id: template.id,
                                viewId: view.id,
                              }),
                            )
                          }
                        >
                          {t('dbx.templates.setDefaultView')}
                        </button>
                        {data.defaultTemplateId === template.id ? (
                          <button
                            type="button"
                            onClick={() =>
                              action(() => onMutate({ type: 'template.default', id: null }))
                            }
                          >
                            {t('dbx.templates.clearDefaultDatabase')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              action(() =>
                                onMutate({
                                  type: 'template.default',
                                  id: template.id,
                                }),
                              )
                            }
                          >
                            {t('dbx.templates.setDefaultDatabase')}
                          </button>
                        )}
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
            {onEdit && (
              <button type="button" className="qdb-template-plain" onClick={() => action(onEdit)}>
                <Plus size={15} aria-hidden="true" />
                {t('dbx.templates.new')}
              </button>
            )}
            {onMutate && (templates.length > 0 || view.defaultTemplateId !== undefined) && (
              <div className="qdb-template-defaults">
                {view.defaultTemplateId !== null && (
                  <button
                    type="button"
                    onClick={() =>
                      action(() =>
                        onMutate({
                          type: 'template.default',
                          id: null,
                          viewId: view.id,
                        }),
                      )
                    }
                  >
                    {t('dbx.templates.setBlankDefaultView')}
                  </button>
                )}
                {view.defaultTemplateId !== undefined && (
                  <button
                    type="button"
                    onClick={() =>
                      action(() =>
                        onMutate({
                          type: 'template.default',
                          id: null,
                          viewId: view.id,
                          inherit: true,
                        }),
                      )
                    }
                  >
                    {t('dbx.templates.inheritDefault')}
                  </button>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
