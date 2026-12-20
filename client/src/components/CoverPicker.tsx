import { useState, useRef, useCallback } from 'react';
import * as api from '../lib/api';
import { useI18n } from '../i18n';

const GRADIENTS = [
  { id: 'gradient-1', value: 'linear-gradient(135deg, #fdfcfb 0%, #e2d1c3 100%)' },
  { id: 'gradient-2', value: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)' },
  { id: 'gradient-3', value: 'linear-gradient(135deg, #f093fb 0%, #f5576c 100%)' },
  { id: 'gradient-4', value: 'linear-gradient(135deg, #4facfe 0%, #00f2fe 100%)' },
  { id: 'gradient-5', value: 'linear-gradient(135deg, #43e97b 0%, #38f9d7 100%)' },
  { id: 'gradient-6', value: 'linear-gradient(135deg, #fa709a 0%, #fee140 100%)' },
  { id: 'gradient-7', value: 'linear-gradient(135deg, #a18cd1 0%, #fbc2eb 100%)' },
  { id: 'gradient-8', value: 'linear-gradient(135deg, #ffecd2 0%, #fcb69f 100%)' },
];

const SOLIDS = [
  { id: 'solid-1', value: '#f7f6f3' },
  { id: 'solid-2', value: '#eee8dc' },
  { id: 'solid-3', value: '#e8deee' },
  { id: 'solid-4', value: '#d8e8ee' },
  { id: 'solid-5', value: '#daeeda' },
  { id: 'solid-6', value: '#fde2e2' },
  { id: 'solid-7', value: '#37352f' },
  { id: 'solid-8', value: '#2383e2' },
];

type Tab = 'gradient' | 'solid' | 'image';

interface Props {
  current?: string;
  onSelect: (cover: string) => void;
  onRemove: () => void;
  onClose: () => void;
  uploadImage?: (file: File) => Promise<{ url: string }>;
}

export function CoverPicker({ current, onSelect, onRemove, onClose, uploadImage = api.uploadFile }: Props) {
  const { t } = useI18n();
  const isCurrentImage = current?.startsWith('image:');
  const [tab, setTab] = useState<Tab>(isCurrentImage ? 'image' : 'gradient');
  const [imageUrl, setImageUrl] = useState('');
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleImageSubmit = () => {
    const url = imageUrl.trim();
    if (!url) return;
    onSelect(`image:50:${url}`);
    onClose();
  };

  const handleFileUpload = useCallback(
    async (file: File) => {
      if (!file.type.startsWith('image/')) return;
      setUploading(true);
      try {
        // Shared api helper: carries credentials, the locale header and 401 handling.
        const { url } = await uploadImage(file);
        onSelect(`image:50:${url}`);
        onClose();
      } catch (e) {
        console.error('Failed to upload cover image', e);
      } finally {
        setUploading(false);
      }
    },
    [onSelect, onClose, uploadImage],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      const file = e.dataTransfer.files[0];
      if (file) handleFileUpload(file);
    },
    [handleFileUpload],
  );

  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) handleFileUpload(file);
    },
    [handleFileUpload],
  );

  return (
    <div className="cover-picker" onClick={(e) => e.stopPropagation()}>
      <div className="cover-picker-header">
        <span>{t('coverPicker.title')}</span>
        {current && (
          <button
            className="cover-picker-remove"
            onClick={() => {
              onRemove();
              onClose();
            }}
          >
            {t('coverPicker.remove')}
          </button>
        )}
      </div>

      <div className="cover-picker-tabs">
        <button
          className={`cover-tab ${tab === 'gradient' ? 'active' : ''}`}
          onClick={() => setTab('gradient')}
        >
          {t('coverPicker.tab.gradient')}
        </button>
        <button
          className={`cover-tab ${tab === 'solid' ? 'active' : ''}`}
          onClick={() => setTab('solid')}
        >
          {t('coverPicker.tab.solid')}
        </button>
        <button
          className={`cover-tab ${tab === 'image' ? 'active' : ''}`}
          onClick={() => setTab('image')}
        >
          {t('coverPicker.tab.image')}
        </button>
      </div>

      {tab === 'gradient' && (
        <div className="cover-picker-grid">
          {GRADIENTS.map((c) => (
            <button
              key={c.id}
              className={`cover-option ${current === c.value ? 'selected' : ''}`}
              style={{ background: c.value }}
              onClick={() => {
                onSelect(c.value);
                onClose();
              }}
            />
          ))}
        </div>
      )}

      {tab === 'solid' && (
        <div className="cover-picker-grid">
          {SOLIDS.map((c) => (
            <button
              key={c.id}
              className={`cover-option ${current === c.value ? 'selected' : ''}`}
              style={{ background: c.value }}
              onClick={() => {
                onSelect(c.value);
                onClose();
              }}
            />
          ))}
        </div>
      )}

      {tab === 'image' && (
        <div className="cover-image-section">
          <div className="cover-image-input-row">
            <input
              type="text"
              className="cover-image-input"
              placeholder={t('coverPicker.imageUrlPlaceholder')}
              value={imageUrl}
              onChange={(e) => setImageUrl(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleImageSubmit()}
            />
            <button
              className="cover-image-submit"
              onClick={handleImageSubmit}
              disabled={!imageUrl.trim()}
            >
              {t('coverPicker.apply')}
            </button>
          </div>

          {/* Drop zone / file picker */}
          <div
            className={`cover-upload-zone${dragOver ? ' drag-over' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={handleFileChange}
            />
            {uploading ? (
              <span className="cover-upload-text">{t('coverPicker.uploading')}</span>
            ) : (
              <>
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  className="cover-upload-icon"
                >
                  <path
                    d="M12 16V8m0 0l-3 3m3-3l3 3"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M20 16.5A3.5 3.5 0 0018.5 10 5 5 0 008.12 9.88 3.5 3.5 0 004 13.5 3.5 3.5 0 007.5 17"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <span className="cover-upload-text">{t('coverPicker.uploadHint')}</span>
              </>
            )}
          </div>

          {imageUrl.trim() && (
            <div className="cover-image-preview">
              <img
                src={imageUrl.trim()}
                alt={t('coverPicker.previewAlt')}
                onError={(e) => {
                  (e.target as HTMLImageElement).style.display = 'none';
                }}
                onLoad={(e) => {
                  (e.target as HTMLImageElement).style.display = 'block';
                }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
