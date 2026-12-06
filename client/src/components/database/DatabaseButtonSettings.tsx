import { useId } from 'react';
import { Trash2 } from 'lucide-react';
import { DATABASE_BUTTON_TARGET_TYPES, type DbButtonSettings, type DbProperty, type DbRowOpenMode } from '../../../../worker/src/lib/database-types';
import { databaseButtonUrl } from '../../../../worker/src/lib/database-button';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import { CellEditor } from './CellValue';

type EditableType = (typeof DATABASE_BUTTON_TARGET_TYPES)[number];

export function DatabaseButtonSettings({ settings, properties, disabled, onChange }: {
  settings: DbButtonSettings;
  properties: readonly DbProperty[];
  disabled: boolean;
  onChange: (settings: DbButtonSettings) => void;
}) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const edits = settings.edits ?? [];
  const destination = settings.open;
  const addressErrorId = useId();
  const invalidAddress = destination?.kind === 'url' && !!destination.url && !databaseButtonUrl(destination.url);
  const available = properties.filter(({ type, id }) =>
    DATABASE_BUTTON_TARGET_TYPES.includes(type as EditableType) && !edits.some((edit) => edit.propertyId === id));
  const updateConfirmation = (field: 'message' | 'accept' | 'cancel', value: string) => {
    if (settings.confirm) onChange({ ...settings, confirm: { ...settings.confirm, [field]: value } });
  };
  const chooseDestination = (kind: string) => {
    if (kind === 'row') onChange({ ...settings, open: { kind, mode: 'center' } });
    else if (kind === 'page') onChange({ ...settings, open: { kind, pageId: '' } });
    else if (kind === 'url') onChange({ ...settings, open: { kind, url: '' } });
    else onChange({ ...settings, open: undefined });
  };
  return (
    <fieldset className="qdb-button-settings" disabled={disabled}>
      <legend>{t('dbx.button.settings')}</legend>
      <label>
        {t('dbx.button.label')}
        <input maxLength={100} value={settings.label ?? ''} onChange={(event) =>
          onChange({ ...settings, label: event.currentTarget.value })} />
      </label>
      {edits.map((edit) => {
        const target = properties.find(({ id, type }) => id === edit.propertyId && type === edit.propertyType);
        const name = target?.name ?? t('dbx.button.missingProperty');
        return (
          <div className="qdb-button-edit" key={edit.propertyId}>
            <span>{name}</span>
            {target && <CellEditor property={target} value={edit.value} readOnly={disabled}
              onChange={(value) => onChange({ ...settings, edits: edits.map((current) =>
                current.propertyId === edit.propertyId ? { ...current, value } : current) })} />}
            <button type="button" className="qdb-property-icon-button"
              aria-label={t('dbx.button.removeEdit', { name })}
              onClick={() => onChange({ ...settings, edits: edits.filter(({ propertyId }) => propertyId !== edit.propertyId) })}>
              <Trash2 size={15} aria-hidden="true" />
            </button>
          </div>
        );
      })}
      <label>
        {t('dbx.button.editProperty')}
        <select value="" disabled={!available.length || edits.length >= 30} onChange={(event) => {
          const target = available.find(({ id }) => id === event.currentTarget.value);
          if (target) onChange({
            ...settings, edits: [...edits, { propertyId: target.id, propertyType: target.type as EditableType, value: null }],
          });
        }}>
          <option value="">{t('dbx.button.chooseProperty')}</option>
          {available.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
      <label>
        {t('dbx.button.open')}
        <select value={destination?.kind ?? ''} onChange={(event) => chooseDestination(event.currentTarget.value)}>
          <option value="">{t('dbx.button.open.none')}</option>
          <option value="row">{t('dbx.button.open.row')}</option>
          <option value="page">{t('dbx.button.open.page')}</option>
          <option value="url">{t('dbx.button.open.url')}</option>
        </select>
      </label>
      {destination?.kind === 'row' && (
        <label>
          {t('dbx.button.open.mode')}
          <select value={destination.mode} onChange={(event) => onChange({
            ...settings, open: { ...destination, mode: event.currentTarget.value as DbRowOpenMode },
          })}>
            <option value="side">{t('dbx.button.open.side')}</option>
            <option value="center">{t('dbx.button.open.center')}</option>
            <option value="page">{t('dbx.button.open.full')}</option>
          </select>
        </label>
      )}
      {destination?.kind === 'page' && (
        <label>
          {t('dbx.button.open.destination')}
          <select value={destination.pageId} onChange={(event) => onChange({
            ...settings, open: { ...destination, pageId: event.currentTarget.value },
          })}>
            <option value="">{t('dbx.button.open.choosePage')}</option>
            {destination.pageId && !pages[destination.pageId] &&
              <option value={destination.pageId}>{t('dbx.button.open.unavailable')}</option>}
            {Object.values(pages).sort((first, second) => first.title.localeCompare(second.title)).map(({ id, title }) =>
              <option key={id} value={id}>{title || t('common.untitled')}</option>)}
          </select>
        </label>
      )}
      {destination?.kind === 'url' && (
        <label>
          {t('dbx.button.open.address')}
          <input type="url" maxLength={2000} value={destination.url}
            aria-label={t('dbx.button.open.address')} aria-invalid={invalidAddress}
            aria-describedby={invalidAddress ? addressErrorId : undefined}
            onChange={(event) => onChange({ ...settings, open: { ...destination, url: event.currentTarget.value } })} />
          {invalidAddress && <span id={addressErrorId} className="qdb-property-error">{t('dbx.button.open.invalidAddress')}</span>}
        </label>
      )}
      <label className="qdb-button-confirm-toggle">
        <input type="checkbox" checked={!!settings.confirm} onChange={(event) => onChange({
          ...settings,
          confirm: event.currentTarget.checked ? {
            message: t('dbx.button.confirmDefault'), accept: t('dbx.button.run'), cancel: t('dbx.property.cancel'),
          } : undefined,
        })} />
        {t('dbx.button.requireConfirmation')}
      </label>
      {settings.confirm && (['message', 'accept', 'cancel'] as const).map((field) => (
        <label key={field}>
          {t(`dbx.button.confirm.${field}`)}
          <input value={settings.confirm![field]} maxLength={field === 'message' ? 500 : 60}
            onChange={(event) => updateConfirmation(field, event.currentTarget.value)} />
        </label>
      ))}
    </fieldset>
  );
}
