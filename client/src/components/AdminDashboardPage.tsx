import { useCallback, useEffect, useState } from 'react';
import type { AdminAiProvider, AdminOverview, AdminTeam, AdminUser } from '../lib/api';
import {
  addAdminTeamMember,
  createAdminTeam,
  createAdminUser,
  deleteAdminAiKey,
  deleteAdminTeam,
  deleteAdminUser,
  fetchAdminAiKeys,
  fetchAdminOverview,
  fetchAdminTeams,
  fetchAdminUsers,
  logout,
  resetAdminUserPassword,
  setAdminAiKey,
} from '../lib/api';
import { CustomDropdown } from './CustomDropdown';

const DEFAULT_PASSWORD = '1234';

export function AdminDashboardPage() {
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [teams, setTeams] = useState<AdminTeam[]>([]);
  const [providers, setProviders] = useState<AdminAiProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newName, setNewName] = useState('');

  const [teamName, setTeamName] = useState('');
  const [teamOwnerId, setTeamOwnerId] = useState('');
  const [memberPickByTeam, setMemberPickByTeam] = useState<Record<string, string>>({});
  const [keyInputs, setKeyInputs] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [overviewRes, usersRes, teamsRes, providersRes] = await Promise.all([
        fetchAdminOverview(),
        fetchAdminUsers(),
        fetchAdminTeams(),
        fetchAdminAiKeys(),
      ]);
      setOverview(overviewRes);
      setUsers(usersRes.users);
      setTeams(teamsRes.teams);
      setProviders(providersRes.providers);
      if (!teamOwnerId && usersRes.users.length > 0) {
        setTeamOwnerId(usersRes.users[0].id);
      }
    } catch (e: any) {
      setError(e?.message || 'Failed to load admin dashboard');
    } finally {
      setLoading(false);
    }
  }, [teamOwnerId]);

  useEffect(() => {
    load();
  }, [load]);

  const runTask = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await task();
      await load();
    } catch (e: any) {
      setError(e?.message || 'Action failed');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUsername.trim() || !newPassword.trim()) return;
    await runTask(async () => {
      await createAdminUser({
        username: newUsername.trim(),
        password: newPassword,
        name: newName.trim(),
      });
      setNewUsername('');
      setNewPassword('');
      setNewName('');
    });
  };

  const handleResetPassword = async (userId: string) => {
    const input = window.prompt('새 비밀번호를 입력하세요 (최소 4자)', DEFAULT_PASSWORD);
    if (!input) return;
    await runTask(async () => {
      await resetAdminUserPassword(userId, input);
    });
  };

  const handleDeleteUser = async (user: AdminUser) => {
    if (!window.confirm(`${user.username} 사용자를 삭제할까요?`)) return;
    await runTask(async () => {
      await deleteAdminUser(user.id);
    });
  };

  const handleCreateTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!teamName.trim() || !teamOwnerId) return;
    await runTask(async () => {
      await createAdminTeam({ name: teamName.trim(), ownerId: teamOwnerId });
      setTeamName('');
    });
  };

  const handleAddMember = async (teamId: string) => {
    const userId = memberPickByTeam[teamId];
    if (!userId) return;
    await runTask(async () => {
      await addAdminTeamMember(teamId, userId);
      setMemberPickByTeam(prev => ({ ...prev, [teamId]: '' }));
    });
  };

  const handleDeleteTeam = async (team: AdminTeam) => {
    if (!window.confirm(`${team.name} 팀을 삭제할까요?`)) return;
    await runTask(async () => {
      await deleteAdminTeam(team.id);
    });
  };

  const handleSetKey = async (provider: string) => {
    const value = (keyInputs[provider] || '').trim();
    if (!value) return;
    await runTask(async () => {
      await setAdminAiKey(provider, value);
      setKeyInputs(prev => ({ ...prev, [provider]: '' }));
    });
  };

  const handleDeleteKey = async (provider: string) => {
    await runTask(async () => {
      await deleteAdminAiKey(provider);
    });
  };

  const handleLogout = async () => {
    try {
      await logout();
    } catch {}
    window.location.href = '/login';
  };

  if (loading) {
    return <div className="admin-dashboard-loading">Loading admin dashboard...</div>;
  }

  return (
    <div className="admin-dashboard-page">
      <div className="admin-dashboard-shell">
        <header className="admin-dashboard-header">
          <div>
            <div className="admin-dashboard-badge">관리자 모드</div>
            <h1>Admin Dashboard</h1>
            <p>{overview?.admin?.username || 'admin'} 계정 전용 관리 화면</p>
          </div>
          <div className="admin-dashboard-actions">
            <button onClick={load} disabled={busy}>새로고침</button>
            <button onClick={handleLogout}>로그아웃</button>
          </div>
        </header>

        {busy && <div className="admin-dashboard-busy">작업을 처리 중입니다...</div>}
        {error && <div className="admin-dashboard-error">{error}</div>}

        <section className="admin-dashboard-cards">
          <div className="admin-card"><strong>사용자</strong><span>{overview?.counts.users ?? 0}</span></div>
          <div className="admin-card"><strong>팀</strong><span>{overview?.counts.teams ?? 0}</span></div>
          <div className="admin-card"><strong>대기 초대</strong><span>{overview?.counts.pendingInvites ?? 0}</span></div>
          <div className="admin-card"><strong>AI Key 설정</strong><span>{overview?.counts.configuredProviders ?? 0}</span></div>
        </section>

        <div className="admin-panel-grid">
          <section className="admin-panel">
            <h2>사용자 관리</h2>
            <form className="admin-inline-form is-single-line" onSubmit={handleCreateUser}>
              <input value={newUsername} onChange={e => setNewUsername(e.target.value)} placeholder="username" />
              <input value={newPassword} onChange={e => setNewPassword(e.target.value)} placeholder="password" />
              <input value={newName} onChange={e => setNewName(e.target.value)} placeholder="name(optional)" />
              <button type="submit" disabled={busy}>생성</button>
            </form>
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Username</th>
                    <th>Name</th>
                    <th>비번변경</th>
                    <th>액션</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((user) => (
                    <tr key={user.id}>
                      <td>{user.username}{user.isDefaultAdmin ? ' (admin)' : ''}</td>
                      <td>{user.name || '-'}</td>
                      <td>{user.mustChangePassword ? '예' : '아니오'}</td>
                      <td>
                        <div className="admin-table-actions">
                          <button onClick={() => handleResetPassword(user.id)} disabled={busy}>비번 초기화</button>
                          <button onClick={() => handleDeleteUser(user)} disabled={busy || user.isDefaultAdmin}>삭제</button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="admin-panel">
            <h2>팀 관리</h2>
            <form className="admin-inline-form" onSubmit={handleCreateTeam}>
              <input value={teamName} onChange={e => setTeamName(e.target.value)} placeholder="team name" />
              <CustomDropdown
                value={teamOwnerId}
                onChange={setTeamOwnerId}
                placeholder="owner 선택"
                className="admin-dropdown"
                options={[
                  { value: '', label: 'owner 선택' },
                  ...users.map((u) => ({ value: u.id, label: u.username })),
                ]}
              />
              <button type="submit" disabled={busy}>팀 생성</button>
            </form>

            {teams.map((team) => (
              <div key={team.id} className="admin-team-card">
                <div className="admin-team-top">
                  <div>
                    <strong>{team.name}</strong>
                    <span> owner: {team.ownerUsername || team.ownerId || '-'}</span>
                  </div>
                  <button onClick={() => handleDeleteTeam(team)} disabled={busy}>팀 삭제</button>
                </div>
                <div className="admin-team-members">
                  {team.memberDetails.length === 0 ? '멤버 없음' : team.memberDetails.map(m => m.username).join(', ')}
                </div>
                <div className="admin-inline-form">
                  <CustomDropdown
                    value={memberPickByTeam[team.id] || ''}
                    onChange={(value) => setMemberPickByTeam(prev => ({ ...prev, [team.id]: value }))}
                    placeholder="멤버 추가"
                    className="admin-dropdown"
                    options={[
                      { value: '', label: '멤버 추가' },
                      ...users
                        .filter((u) => !team.members.includes(u.id))
                        .map((u) => ({ value: u.id, label: u.username })),
                    ]}
                  />
                  <button onClick={() => handleAddMember(team.id)} disabled={busy}>멤버 추가</button>
                </div>
              </div>
            ))}
          </section>
        </div>

        <section className="admin-panel">
          <h2>AI Key 관리</h2>
          <div className="admin-ai-grid">
            {providers.map((provider) => (
              <div key={provider.provider} className="admin-ai-item">
                <div className="admin-ai-head">
                  <strong>{provider.provider}</strong>
                  <span>{provider.configured ? provider.masked : '미설정'}</span>
                </div>
                <div className="admin-inline-form is-single-line">
                  <input
                    value={keyInputs[provider.provider] || ''}
                    onChange={(e) => setKeyInputs(prev => ({ ...prev, [provider.provider]: e.target.value }))}
                    placeholder="new api key"
                  />
                  <div className="admin-inline-actions">
                    <button onClick={() => handleSetKey(provider.provider)} disabled={busy}>저장</button>
                    <button onClick={() => handleDeleteKey(provider.provider)} disabled={busy || !provider.configured}>삭제</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="admin-panel">
          <h2>운영 안내</h2>
          <p className="admin-note">
            새 계정은 기본적으로 비밀번호 변경이 강제됩니다. 비밀번호 초기화도 동일하게 변경 강제가 켜집니다.
          </p>
          <p className="admin-note">기본 관리자(admin)는 삭제할 수 없습니다.</p>
        </section>
      </div>
    </div>
  );
}

