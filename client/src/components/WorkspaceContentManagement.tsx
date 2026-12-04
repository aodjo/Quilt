import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import { WorkspaceAdminDialog } from './WorkspaceAdminDialog';

const directPermissions: api.PagePermission[] = ['view', 'comment', 'edit', 'full'];
type ManagementChange = api.WorkspaceContentManagementChange;
type GeneralAccess = api.WorkspaceContentManagementDetail['generalAccess'];

function PermissionEditor({ detail, workspaceName, busy, update }: {
  detail: api.WorkspaceContentManagementDetail;
  workspaceName: string;
  busy: boolean;
  update: (change: ManagementChange) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const [generalDraft, setGeneralDraft] = useState<{ access: GeneralAccess; permission: api.PagePermission }>();
  const { access, permission } = generalDraft ?? { access: detail.generalAccess, permission: detail.permission };
  const [member, setMember] = useState('');
  const [grantedPermission, setGrantedPermission] = useState<api.PagePermission>('view');
  const [unpublish, setUnpublish] = useState(false);
  const directPeople = detail.people.filter((person) => !person.inherited);
  const inheritedPeople = detail.people.filter((person) => person.inherited || person.inheritedPermission);
  const canSave = access !== 'team' && (!detail.protected || access === 'restricted') &&
    (access !== detail.generalAccess || (access !== 'restricted' && permission !== detail.permission));
  const describeAccess = (value: GeneralAccess) => t(`sharing.${value}`, { name: workspaceName });
  const describePermission = (value: api.PagePermission) => t(`sharing.${value}`);
  const availableMembers = detail.members.filter(({ id }) => id !== detail.ownerId && !directPeople.some((person) => person.id === id));
  const selectedMember = availableMembers.find((option) => option.id === member);

  const saveGeneral = async () => {
    if (!canSave) return;
    if (await update({ kind: 'general', access, permission: access === 'restricted' ? 'view' : permission })) setGeneralDraft(undefined);
  };

  return <div className="workspace-content-management">
    {detail.protected && <p>{t('workspace.content.manageProtected')}</p>}
    {detail.parentTitle && <p>{detail.parentTitle}</p>}
    <section>
      <h3>{t('sharing.general')}</h3>
      <form className="workspace-content-manage-controls" onSubmit={(event) => { event.preventDefault(); void saveGeneral(); }}>
        <label>
          <select className="settings-input" data-workspace-content-manage-access="" value={access} disabled={busy}
            aria-label={t('sharing.general')}
            onChange={(event) => {
              const nextAccess = event.target.value as GeneralAccess;
              setGeneralDraft({ access: nextAccess, permission: nextAccess === 'link' && permission === 'full' ? 'view' : permission });
            }}>
            <option value="restricted">{describeAccess('restricted')}</option>
            {detail.generalAccess === 'team' && <option value="team" disabled>{describeAccess('team')}</option>}
            {(detail.generalAccess === 'workspace' || !detail.protected) &&
              <option value="workspace" disabled={detail.protected}>{describeAccess('workspace')}</option>}
            {(detail.generalAccess === 'link' || !detail.protected) &&
              <option value="link" disabled={detail.protected}>{describeAccess('link')}</option>}
          </select>
        </label>
        {access !== 'restricted' && <label>
          <span className="settings-label">{t('sharing.generalPermission')}</span>
          <select className="settings-input" data-workspace-content-manage-permission="" value={permission}
            disabled={busy || detail.protected || access === 'team'}
            onChange={(event) => setGeneralDraft({ access, permission: event.target.value as api.PagePermission })}>
            {directPermissions.filter((value) => value !== 'full' || access !== 'link' || permission === 'full')
              .map((value) => <option key={value} value={value} disabled={access === 'link' && value === 'full'}>{describePermission(value)}</option>)}
          </select>
        </label>}
        <button type="submit" className="workspace-admin-primary" data-workspace-content-manage-save="" disabled={busy || !canSave}>
          {t('workspace.content.manageSave')}
        </button>
      </form>
    </section>
    <section>
      <h3>{t('workspace.content.people')}</h3>
      {!!directPeople.length && <ul className="workspace-content-manage-people">
        {directPeople.map((person) => <li key={person.id} data-workspace-content-manage-person={person.id}>
          <span>{person.name}{(person.id === detail.ownerId || detail.protected) &&
            <small>{t(person.id === detail.ownerId ? 'workspace.content.manageOwner' : `sharing.${person.permission}`)}</small>}</span>
          {person.id !== detail.ownerId && !detail.protected && <select className="settings-input"
            data-workspace-content-manage-person-permission="" value={person.permission} disabled={busy}
            aria-label={t('workspace.content.managePersonPermission', { name: person.name })}
            onChange={(event) => void update({ kind: 'grant', userId: person.id, permission: event.target.value as api.PagePermission })}>
            {directPermissions.map((value) => <option key={value} value={value}>{describePermission(value)}</option>)}
          </select>}
          {person.id !== detail.ownerId && <button type="button" data-workspace-content-manage-revoke="" disabled={busy}
            aria-label={t('workspace.content.manageRemovePerson', { name: person.name })}
            onClick={() => void update({ kind: 'revoke', userId: person.id })}>
            {t('sharing.remove')}
          </button>}
        </li>)}
      </ul>}
      {(availableMembers.length > 0 || detail.protected) && <form className="workspace-content-manage-controls"
        onSubmit={(event) => {
          event.preventDefault();
          if (selectedMember && !detail.protected) {
            void update({ kind: 'grant', userId: selectedMember.id, permission: grantedPermission }).then((saved) => {
              if (saved) {
                setMember('');
                setGrantedPermission('view');
              }
            });
          }
        }}>
        <label>
          <span className="settings-label">{t('workspace.content.manageMember')}</span>
          <select className="settings-input" data-workspace-content-manage-member="" value={member}
            disabled={busy || detail.protected} onChange={(event) => {
              setMember(event.target.value);
              setGrantedPermission('view');
            }}>
            <option value="">{t('workspace.content.manageChooseMember')}</option>
            {availableMembers.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <label>
          <span className="settings-label">{t('workspace.content.manageMemberPermission')}</span>
          <select className="settings-input" data-workspace-content-manage-grant-permission="" value={grantedPermission}
            disabled={busy || !selectedMember || detail.protected}
            onChange={(event) => setGrantedPermission(event.target.value as api.PagePermission)}>
            {directPermissions.map((value) => <option key={value} value={value}>{describePermission(value)}</option>)}
          </select>
        </label>
        <button type="submit" className="workspace-admin-primary" data-workspace-content-manage-grant=""
          disabled={busy || !selectedMember || detail.protected}>
          {t('workspace.content.manageSave')}
        </button>
      </form>}
    </section>
    {(!!detail.inheritedAccess?.length || !!inheritedPeople.length) && <section data-workspace-content-manage-inherited="">
      <h3>{t('workspace.content.inheritedAccess')}</h3>
      <ul className="workspace-content-manage-people">
        {detail.inheritedAccess?.map(({ access: inheritedAccess, permission: inheritedPermission }) =>
          <li key={`${inheritedAccess}-${inheritedPermission}`}>{describeAccess(inheritedAccess)}<small>{describePermission(inheritedPermission)}</small></li>)}
        {inheritedPeople.map((person) => <li key={person.id} data-workspace-content-manage-person={person.inherited ? person.id : undefined}>
          {person.name}<small>{describePermission(person.inheritedPermission ?? person.permission)}</small>
        </li>)}
      </ul>
    </section>}
    <section className="workspace-content-manage-publication">
      <h3>{t('workspace.content.managePublication')}</h3>
      <span data-workspace-content-manage-publication={detail.published ? 'published' : 'unpublished'}>
        {t(detail.published ? 'workspace.content.managePublished' : 'workspace.content.manageUnpublished')}
      </span>
      {detail.published && (unpublish ? <div className="workspace-content-manage-unpublish" role="group"
        aria-label={t('workspace.content.manageConfirmUnpublish')}>
        <p>{t('workspace.content.manageConfirmUnpublish')}</p>
        <button type="button" disabled={busy} onClick={() => setUnpublish(false)}>{t('common.cancel')}</button>
        <button type="button" className="trash-danger" data-workspace-content-manage-confirm-unpublish="" disabled={busy}
          onClick={() => void update({ kind: 'unpublish' }).then((saved) => { if (saved) setUnpublish(false); })}>{t('publish.revoke')}</button>
      </div> : <button type="button" data-workspace-content-manage-unpublish="" disabled={busy}
        onClick={() => setUnpublish(true)}>{t('publish.revoke')}</button>)}
    </section>
  </div>;
}

export function WorkspaceContentManagement({ status, recordId, type, title, workspaceId, workspaceName, onClose }: {
  status: api.WorkspaceContentManagementStatus;
  recordId: string;
  type: api.WorkspaceContentItem['type'];
  title: string;
  workspaceId: string;
  workspaceName: string;
  onClose: (changed: boolean) => void;
}) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [detail, setDetail] = useState<api.WorkspaceContentManagementDetail>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string }>();
  const mutation = useRef<AbortController>(null);
  const changed = useRef(false);
  const database = type === 'database';
  const currentTitle = !detail ? title
    : detail.protected ? t(database ? 'workspace.content.protectedDatabase' : 'workspace.content.protectedPage')
      : detail.title || t(database ? 'sidebar.untitledDatabase' : 'common.untitled');

  useEffect(() => {
    const controller = new AbortController();
    void api.fetchWorkspaceContentManagement(workspaceId, status, recordId, controller.signal).then(
      (result) => { if (!controller.signal.aborted) setDetail(result); },
      () => { if (!controller.signal.aborted) setLoadFailed(true); },
    );
    return () => controller.abort();
  }, [attempt, recordId, status, workspaceId]);

  useEffect(() => () => mutation.current?.abort(), []);

  const update = async (change: ManagementChange) => {
    if (!detail || mutation.current) return false;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await api.updateWorkspaceContentManagement(workspaceId, status, recordId,
        { ...change, generation: detail.generation }, controller.signal);
      if (controller.signal.aborted) return false;
      changed.current = true;
      setDetail(result);
      setFeedback({ error: false, message: t('workspace.content.manageSaved') });
      return true;
    } catch (error) {
      if (!controller.signal.aborted) {
        setFeedback({ error: true, message: error instanceof Error ? error.message : t('workspace.content.manageFailed') });
        if (error instanceof api.ApiError && error.status === 409) {
          setDetail(undefined);
          setAttempt((previous) => previous + 1);
        }
      }
      return false;
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return <WorkspaceAdminDialog kind="manage" title={t('workspace.content.managePermissions')} busy={busy}
    onClose={() => onClose(changed.current)} actions={<button type="button" autoFocus disabled={busy} onClick={() => onClose(changed.current)}>
      {t('publish.close')}
    </button>}>
    <p>{currentTitle}</p>
    {loadFailed ? <div className="workspace-admin-feedback" role="alert">
      <span>{t('workspace.content.manageLoadFailed')}</span>
      <button type="button" onClick={() => { setLoadFailed(false); setAttempt((previous) => previous + 1); }}>
        {t('trash.retry')}
      </button>
    </div> : !detail ? <p role="status">{t('common.loading')}</p>
      : <PermissionEditor detail={detail} workspaceName={workspaceName} busy={busy} update={update} />}
    {feedback && <p className="workspace-admin-feedback" role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
  </WorkspaceAdminDialog>;
}
