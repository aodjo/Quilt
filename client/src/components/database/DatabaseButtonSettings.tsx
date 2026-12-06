import { useEffect, useId, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { DATABASE_BUTTON_TARGET_TYPES, type DbButtonEdit, type DbButtonSettings, type DbData, type DbProperty, type DbRowOpenMode } from '../../../../worker/src/lib/database-types';
import { databaseButtonUrl } from '../../../../worker/src/lib/database-button';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import { fetchWorkspace, type WorkspaceMember } from '../../lib/api';
import { useOptionalWorkspaces } from '../../workspaces';
import { CellEditor } from './CellValue';

type EditableType = DbButtonEdit['propertyType'];

function ButtonPropertyEdits({ edits = [], properties, label, disabled, onChange }: {
  edits?: readonly DbButtonEdit[];
  properties: readonly DbProperty[];
  label: string;
  disabled: boolean;
  onChange: (edits: DbButtonEdit[]) => void;
}) {
  const { t } = useI18n();
  const available = properties.filter(({ type, id }) =>
    DATABASE_BUTTON_TARGET_TYPES.includes(type as EditableType) && !edits.some((edit) => edit.propertyId === id));
  return <>
    {edits.map((edit) => {
      const target = properties.find(({ id, type }) => id === edit.propertyId && type === edit.propertyType);
      const name = target?.name ?? t('dbx.button.missingProperty');
      return (
        <div className="qdb-button-edit" key={edit.propertyId}>
          <span>{name}</span>
          {target && <CellEditor property={target} value={edit.value} readOnly={disabled}
            onChange={(value) => onChange(edits.map((current) =>
              current.propertyId === edit.propertyId ? { ...current, value } : current))} />}
          <button type="button" className="qdb-property-icon-button"
            aria-label={t('dbx.button.removeEdit', { name })}
            onClick={() => onChange(edits.filter(({ propertyId }) => propertyId !== edit.propertyId))}>
            <Trash2 size={15} aria-hidden="true" />
          </button>
        </div>
      );
    })}
    <label>
      {label}
      <select value="" disabled={!available.length || edits.length >= 30} onChange={(event) => {
        const target = available.find(({ id }) => id === event.currentTarget.value);
        if (target) onChange([...edits, { propertyId: target.id, propertyType: target.type as EditableType, value: null }]);
      }}>
        <option value="">{t('dbx.button.chooseProperty')}</option>
        {available.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>
    </label>
  </>;
}

type ButtonNotification = NonNullable<DbButtonSettings['notify']>;

function ButtonNotificationSettings({ notify, properties, onChange }: {
  notify: ButtonNotification;
  properties: readonly DbProperty[];
  onChange: (notify: ButtonNotification) => void;
}) {
  const { t } = useI18n();
  const workspaceId = useOptionalWorkspaces()?.active.id;
  const [directory, setDirectory] = useState<{ workspaceId: string; members?: WorkspaceMember[] }>();
  const { recipients } = notify;
  const fixed = recipients.kind === 'people';
  useEffect(() => {
    if (!workspaceId || !fixed) return;
    let active = true;
    void fetchWorkspace(workspaceId).then(
      ({ members }) => {
        if (active) setDirectory({ workspaceId, members });
      },
      () => {
        if (active) setDirectory({ workspaceId });
      },
    );
    return () => { active = false; };
  }, [fixed, workspaceId]);
  const members = directory?.workspaceId === workspaceId ? directory?.members : undefined;
  const peopleProperties = properties.filter(({ type }) => type === 'person');
  const updateRecipients = (recipients: ButtonNotification['recipients']) => onChange({ ...notify, recipients });
  return <>
    <label>
      {t('dbx.button.notify.recipients')}
      <select value={recipients.kind} onChange={(event) => updateRecipients(event.currentTarget.value === 'property'
        ? { kind: 'property', propertyId: '' }
        : { kind: 'people', userIds: [] })}>
        <option value="people">{t('dbx.button.notify.people')}</option>
        <option value="property">{t('dbx.button.notify.property')}</option>
      </select>
    </label>
    {recipients.kind === 'people' ? <>
      {recipients.userIds.map((userId) => {
        const member = members?.find(({ id }) => id === userId);
        const name = member?.name || member?.username || t('dbx.button.notify.unavailablePerson');
        return <div key={userId} className="qdb-button-recipient">
          <span>{name}</span>
          <button type="button" className="qdb-property-icon-button"
            aria-label={t('dbx.button.notify.removePerson', { name })}
            onClick={() => updateRecipients({ kind: 'people', userIds: recipients.userIds.filter((id) => id !== userId) })}>
            <Trash2 size={15} aria-hidden="true" />
          </button>
        </div>;
      })}
      <label>
        {t('dbx.button.notify.addPerson')}
        <select value="" disabled={!members?.length || recipients.userIds.length >= 20} onChange={(event) => {
          const id = event.currentTarget.value;
          if (id && !recipients.userIds.includes(id)) updateRecipients({ kind: 'people', userIds: [...recipients.userIds, id] });
        }}>
          <option value="">{t('dbx.button.notify.choosePerson')}</option>
          {members?.filter(({ id }) => !recipients.userIds.includes(id)).map(({ id, name, username }) =>
            <option key={id} value={id}>{name || username}</option>)}
        </select>
      </label>
      {!members && <p className="qdb-property-help" role="status">
        {t(workspaceId && directory?.workspaceId !== workspaceId ? 'common.loading' : 'dbx.button.notify.unavailable')}
      </p>}
    </> : (
      <label>
        {t('dbx.button.notify.property')}
        <select value={recipients.propertyId}
          onChange={(event) => updateRecipients({ kind: 'property', propertyId: event.currentTarget.value })}>
          <option value="">{t('dbx.button.chooseProperty')}</option>
          {peopleProperties.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
    )}
    <label>
      {t('dbx.button.notify.message')}
      <textarea maxLength={2000} value={notify.message}
        onChange={(event) => onChange({ ...notify, message: event.currentTarget.value })} />
    </label>
  </>;
}

export function DatabaseButtonSettings({ settings, data, loadDatabase, disabled, onChange }: {
  settings: DbButtonSettings;
  data: DbData;
  loadDatabase: (id: string) => Promise<DbData>;
  disabled: boolean;
  onChange: (settings: DbButtonSettings) => void;
}) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const [remote, setRemote] = useState<{ id: string; data?: DbData }>();
  const create = settings.create;
  const targetId = create?.databaseId;
  const target = !targetId ? data : (remote?.id === targetId ? remote.data : undefined);
  useEffect(() => {
    if (!targetId) return;
    let current = true;
    void loadDatabase(targetId).then(
      (data) => { if (current) setRemote({ id: targetId, data }); },
      () => { if (current) setRemote({ id: targetId }); },
    );
    return () => { current = false; };
  }, [loadDatabase, targetId]);
  const destination = settings.open;
  const addressErrorId = useId();
  const invalidAddress = destination?.kind === 'url' && !!destination.url && !databaseButtonUrl(destination.url);
  const updateConfirmation = (field: 'message' | 'accept' | 'cancel', value: string) => {
    if (settings.confirm) onChange({ ...settings, confirm: { ...settings.confirm, [field]: value } });
  };
  const chooseDestination = (kind: string) => {
    if (kind === 'row' || kind === 'created') onChange({ ...settings, open: { kind, mode: 'center' } });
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
      <ButtonPropertyEdits edits={settings.edits} properties={data.schema.properties}
        label={t('dbx.button.editProperty')} disabled={disabled} onChange={(edits) => onChange({ ...settings, edits })} />
      <label className="qdb-button-confirm-toggle">
        <input type="checkbox" checked={!!create} onChange={(event) => onChange({
          ...settings,
          create: event.currentTarget.checked ? { databaseId: null } : undefined,
          open: !event.currentTarget.checked && settings.open?.kind === 'created' ? undefined : settings.open,
        })} />
        {t('dbx.button.create.enabled')}
      </label>
      {create && <>
        <label>
          {t('dbx.button.create.database')}
          <select value={create.databaseId ?? ''} onChange={(event) => onChange({
            ...settings, create: { databaseId: event.currentTarget.value || null },
          })}>
            <option value="">{t('dbx.button.create.current')}</option>
            {targetId && !pages[targetId] && <option value={targetId}>{t('dbx.button.create.unavailable')}</option>}
            {Object.values(pages).filter(({ type, wrappedKey, permission }) =>
              type === 'database' && !wrappedKey && permission !== 'view' && permission !== 'comment')
              .map(({ id, title }) => <option key={id} value={id}>{title || t('common.untitled')}</option>)}
          </select>
        </label>
        {target ? <>
          <label>
            {t('dbx.button.create.template')}
            <select value={create.templateId === null ? 'blank' : create.templateId ? `template:${create.templateId}` : ''}
              onChange={(event) => {
                const value = event.currentTarget.value;
                onChange({ ...settings, create: { ...create, templateId: value === 'blank' ? null : value ? value.slice(9) : undefined } });
              }}>
              <option value="">{t('dbx.button.create.defaultTemplate')}</option>
              <option value="blank">{t('dbx.button.create.blank')}</option>
              {target.templates?.map(({ id, name }) => <option key={id} value={`template:${id}`}>{name}</option>)}
            </select>
          </label>
          <ButtonPropertyEdits edits={create.edits} properties={target.schema.properties}
            label={t('dbx.button.create.preset')} disabled={disabled} onChange={(edits) =>
              onChange({ ...settings, create: { ...create, edits } })} />
        </> : <p role="status" className="qdb-property-help">
          {t(remote?.id === targetId ? 'dbx.button.create.unavailable' : 'common.loading')}
        </p>}
      </>}
      <label className="qdb-button-confirm-toggle">
        <input type="checkbox" checked={!!settings.notify} onChange={(event) => onChange({
          ...settings,
          notify: event.currentTarget.checked ? { recipients: { kind: 'people', userIds: [] }, message: '' } : undefined,
        })} />
        {t('dbx.button.notify.enabled')}
      </label>
      {settings.notify && <ButtonNotificationSettings notify={settings.notify} properties={data.schema.properties}
        onChange={(notify) => onChange({ ...settings, notify })} />}
      <label>
        {t('dbx.button.open')}
        <select value={destination?.kind ?? ''} onChange={(event) => chooseDestination(event.currentTarget.value)}>
          <option value="">{t('dbx.button.open.none')}</option>
          <option value="row">{t('dbx.button.open.row')}</option>
          {create && <option value="created">{t('dbx.button.create.openCreated')}</option>}
          <option value="page">{t('dbx.button.open.page')}</option>
          <option value="url">{t('dbx.button.open.url')}</option>
        </select>
      </label>
      {(destination?.kind === 'row' || destination?.kind === 'created') && (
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
