import { Trash2 } from 'lucide-react';
import { DATABASE_BUTTON_TARGET_TYPES, type DbButtonSettings, type DbProperty } from '../../../../worker/src/lib/database-types';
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
  const edits = settings.edits ?? [];
  const available = properties.filter(({ type, id }) =>
    DATABASE_BUTTON_TARGET_TYPES.includes(type as EditableType) && !edits.some((edit) => edit.propertyId === id));
  const updateConfirmation = (field: 'message' | 'accept' | 'cancel', value: string) => {
    if (settings.confirm) onChange({ ...settings, confirm: { ...settings.confirm, [field]: value } });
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
