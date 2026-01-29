import { useState } from 'react';
import * as api from '../lib/api';

export function LoginPage() {
  // Login state
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  // Password change state (after login with mustChangePassword)
  const [needsChange, setNeedsChange] = useState(false);
  const [loginPassword, setLoginPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const result = await api.login(username, password);
      if (result.mustChangePassword) {
        setLoginPassword(password);
        setNeedsChange(true);
        setPassword('');
      } else {
        window.location.href = '/';
      }
    } catch (err: any) {
      setError(err.message || '오류가 발생했습니다.');
    } finally {
      setLoading(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (newPassword.length < 4) {
      setError('새 비밀번호는 4자 이상이어야 합니다.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('비밀번호가 일치하지 않습니다.');
      return;
    }

    setLoading(true);
    try {
      await api.changePassword(loginPassword, newPassword);
      window.location.href = '/';
    } catch (err: any) {
      setError(err.message || '오류가 발생했습니다.');
    } finally {
      setLoading(false);
    }
  };

  if (needsChange) {
    return (
      <div className="login-page">
        <div className="login-card">
          <div className="login-logo">Q</div>
          <h1 className="login-title">비밀번호 변경</h1>
          <p className="login-desc">초기 비밀번호를 변경해주세요.</p>

          <form onSubmit={handleChangePassword} className="login-form">
            <input
              type="password"
              className="login-input"
              placeholder="새 비밀번호"
              value={newPassword}
              onChange={e => setNewPassword(e.target.value)}
              required
              minLength={4}
              autoFocus
            />
            <input
              type="password"
              className="login-input"
              placeholder="새 비밀번호 확인"
              value={confirmPassword}
              onChange={e => setConfirmPassword(e.target.value)}
              required
              minLength={4}
            />
            {error && <div className="login-error">{error}</div>}
            <button type="submit" className="login-btn primary" disabled={loading}>
              {loading ? '처리 중...' : '비밀번호 변경'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="login-page">
      <div className="login-card">
        <div className="login-logo">Q</div>
        <h1 className="login-title">Quilt</h1>
        <p className="login-desc">팀 문서 관리 플랫폼</p>

        <form onSubmit={handleLogin} className="login-form">
          <input
            type="text"
            className="login-input"
            placeholder="아이디"
            value={username}
            onChange={e => setUsername(e.target.value)}
            required
          />
          <input
            type="password"
            className="login-input"
            placeholder="비밀번호"
            value={password}
            onChange={e => setPassword(e.target.value)}
            required
            minLength={4}
          />
          {error && <div className="login-error">{error}</div>}
          <button type="submit" className="login-btn primary" disabled={loading}>
            {loading ? '처리 중...' : '로그인'}
          </button>
        </form>
      </div>
    </div>
  );
}
