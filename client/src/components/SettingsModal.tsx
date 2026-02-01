import { useState, useRef, useEffect } from 'react';
import { Modal } from './Modal';
import { useAppContext } from '../App';
import * as api from '../lib/api';

interface Props {
  open: boolean;
  onClose: () => void;
}

export function SettingsModal({ open, onClose }: Props) {
  const { user, refreshUser } = useAppContext();
  const [name, setName] = useState('');
  const [profileImage, setProfileImage] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const messageTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const dragCounter = useRef(0);

  const showMessage = (msg: { type: 'success' | 'error'; text: string }) => {
    clearTimeout(messageTimer.current);
    setMessage(msg);
    if (msg.type === 'success') {
      messageTimer.current = setTimeout(() => setMessage(null), 3000);
    }
  };

  // Reset form when modal opens
  useEffect(() => {
    if (open && user) {
      setName(user.name || '');
      setProfileImage(user.profileImage || '');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setMessage(null);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleAvatarClick = () => {
    fileRef.current?.click();
  };

  const uploadImage = async (file: File) => {
    try {
      const { url } = await api.uploadFile(file);
      setProfileImage(url);
    } catch (err: any) {
      showMessage({ type: 'error', text: err.message || '이미지 업로드 실패' });
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (!file || !file.type.startsWith('image/')) return;
    await uploadImage(file);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await uploadImage(file);
    e.target.value = '';
  };

  const handleSaveProfile = async () => {
    setSaving(true);
    setMessage(null);
    try {
      await api.updateProfile({ name, profileImage });
      refreshUser();
      showMessage({ type: 'success', text: '프로필이 저장되었습니다.' });
    } catch (err: any) {
      showMessage({ type: 'error', text: err.message || '프로필 저장 실패' });
    } finally {
      setSaving(false);
    }
  };

  const handleChangePassword = async () => {
    if (!currentPassword || !newPassword) {
      showMessage({ type: 'error', text: '비밀번호를 입력하세요.' });
      return;
    }
    if (newPassword !== confirmPassword) {
      showMessage({ type: 'error', text: '새 비밀번호가 일치하지 않습니다.' });
      return;
    }
    if (newPassword.length < 4) {
      showMessage({ type: 'error', text: '새 비밀번호는 4자 이상이어야 합니다.' });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      await api.changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      showMessage({ type: 'success', text: '비밀번호가 변경되었습니다.' });
    } catch (err: any) {
      showMessage({ type: 'error', text: err.message || '비밀번호 변경 실패' });
    } finally {
      setSaving(false);
    }
  };

  if (!user) return null;

  const profileDirty = name !== (user.name || '') || profileImage !== (user.profileImage || '');
  const passwordDirty = currentPassword.length > 0 && newPassword.length > 0 && confirmPassword.length > 0;

  return (
    <Modal open={open} onClose={onClose}>
      <div className="settings-modal">
        <div className="settings-header">
          <div className="modal-title">설정</div>
          <button className="settings-close" onClick={onClose}>
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path d="M1 1l12 12M13 1L1 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
            </svg>
          </button>
        </div>

        {message && (
          <div className={`settings-message ${message.type}`}>{message.text}</div>
        )}

        {/* Profile section */}
        <div className="settings-section">
          <div className="settings-profile-row">
            <div className="settings-avatar-col">
              <div
                className={`settings-avatar${dragging ? ' dragging' : ''}`}
                onClick={handleAvatarClick}
                onDragEnter={(e) => { e.preventDefault(); dragCounter.current++; setDragging(true); }}
                onDragOver={(e) => { e.preventDefault(); }}
                onDragLeave={() => { dragCounter.current--; if (dragCounter.current <= 0) { dragCounter.current = 0; setDragging(false); } }}
                onDrop={(e) => { dragCounter.current = 0; handleDrop(e); }}
              >
                {profileImage ? (
                  <img src={profileImage} alt="프로필" />
                ) : (
                  <div className="settings-avatar-placeholder">
                    {(name || user.username || '?')[0].toUpperCase()}
                  </div>
                )}
                <div className="settings-avatar-overlay">
                  <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                    <path d="M14.5 2.5l3 3L6 17H3v-3L14.5 2.5z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                    <path d="M12 5l3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                  </svg>
                </div>
              </div>
              {profileImage && (
                <button className="settings-avatar-remove" onClick={() => setProfileImage('')}>
                  이미지 제거
                </button>
              )}
            </div>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={handleFileChange}
            />
            <div className="settings-profile-fields">
              <div className="settings-field">
                <label className="settings-label">아이디</label>
                <input className="settings-input" value={user.username} disabled />
              </div>
              <div className="settings-field">
                <label className="settings-label">사용자명</label>
                <input
                  className="settings-input"
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder="사용자명을 입력하세요"
                />
              </div>
            </div>
          </div>

          <button
            className="settings-save-btn"
            onClick={handleSaveProfile}
            disabled={saving || !profileDirty}
          >
            {saving ? '저장 중...' : '프로필 저장'}
          </button>
        </div>

        {/* Password section */}
        <div className="settings-section">
          <div className="settings-section-title">비밀번호 변경</div>

          <div className="settings-field">
            <label className="settings-label">현재 비밀번호</label>
            <input
              className="settings-input"
              type="password"
              value={currentPassword}
              onChange={e => setCurrentPassword(e.target.value)}
              placeholder="현재 비밀번호"
            />
          </div>

          <div className="settings-field">
            <label className="settings-label">새 비밀번호</label>
            <input
              className="settings-input"
              type="password"
              value={newPassword}
              onChange={e => setNewPassword(e.target.value)}
              placeholder="새 비밀번호 (4자 이상)"
            />
          </div>

          <div className="settings-field">
            <label className="settings-label">새 비밀번호 확인</label>
            <input
              className="settings-input"
              type="password"
              value={confirmPassword}
              onChange={e => setConfirmPassword(e.target.value)}
              placeholder="새 비밀번호 확인"
            />
          </div>

          <button
            className="settings-save-btn"
            onClick={handleChangePassword}
            disabled={saving || !passwordDirty}
          >
            {saving ? '변경 중...' : '비밀번호 변경'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
