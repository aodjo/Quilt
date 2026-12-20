import { useEffect, useState } from 'react';
import { ChevronDown, House, Plus } from 'lucide-react';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import * as api from '../lib/api';

function TeamMembers({ id }: { id: string }) {
  const { t } = useI18n();
  const [detail, setDetail] = useState<api.TeamDetail>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void api.fetchTeam(id).then(team => { if (active) setDetail(team); })
      .catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [id]);
  if (error) return <p role="alert">{error}</p>;
  if (!detail) return <p role="status">{t('common.loading')}</p>;
  return <ul className="workspace-members">
    {detail.memberDetails.map(member => <li key={member.id}>
      <i aria-hidden="true">{Array.from(member.username)[0]}</i>
      <div>{member.username}</div>
      <span>{t(member.id === detail.ownerId ? 'workspace.owner' : 'workspace.member')}</span>
    </li>)}
  </ul>;
}

export function TeamspaceSettings() {
  const { t } = useI18n();
  const { teams, user, refreshPages } = useAppContext();
  const [expanded, setExpanded] = useState<string>();
  const [edit, setEdit] = useState<{ id?: string; name: string }>();
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    const name = edit?.name.trim();
    if (!name || busy) return;
    setBusy(true);
    setError('');
    try {
      const team = edit?.id ? await api.updateTeam(edit.id, { name }) : await api.createTeam(name);
      setEdit(undefined);
      setQuery('');
      await refreshPages();
      setExpanded(team.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('workspace.failed'));
    } finally {
      setBusy(false);
    }
  }

  return <div className="workspace-settings workspace-teams">
    <div className="workspace-directory-tools">
      <input type="search" value={query} onChange={event => setQuery(event.target.value)}
        aria-label={t('workspace.findTeam')} placeholder={t('workspace.findTeam')} />
      <button type="button" disabled={busy} onClick={() => { setError(''); setEdit({ name: '' }); }}>
        <Plus size={15} aria-hidden="true" />{t('workspace.createTeam')}
      </button>
    </div>
    {edit && <form className="workspace-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>{t('workspace.teamName')}
        <input autoFocus required maxLength={80} value={edit.name} disabled={busy}
          onChange={event => setEdit({ ...edit, name: event.target.value })} />
      </label>
      <button type="button" disabled={busy} onClick={() => { setEdit(undefined); setError(''); }}>{t('common.cancel')}</button>
      <button type="submit" disabled={busy || !edit.name.trim()}>{t('workspace.saveName')}</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    {teams.filter(team => team.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(team =>
      <section key={team.id}>
        <div className="workspace-team-row">
          <button type="button" aria-expanded={expanded === team.id}
            onClick={() => setExpanded(team.id === expanded ? undefined : team.id)}>
            <ChevronDown size={15} aria-hidden="true" /><House size={17} aria-hidden="true" />
            <span>{team.name}</span>
          </button>
          {team.isDefault && <small>{t('workspace.defaultTeam')}</small>}
          <small>{t('workspace.memberCount', { count: team.members.length })}</small>
          {user?.id === team.ownerId && <button type="button" disabled={busy}
            onClick={() => { setEdit({ id: team.id, name: team.name }); setError(''); }}>{t('sidebar.renameTitle')}</button>}
        </div>
        {expanded === team.id && <TeamMembers id={team.id} />}
      </section>)}
  </div>;
}
