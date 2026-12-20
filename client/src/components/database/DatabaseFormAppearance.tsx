import { useRef, useState } from 'react';
import { Image, MoveVertical } from 'lucide-react';
import { formCoverImage, formIconImage, validFormCover } from '../../../../worker/src/lib/database-form-appearance';
import type { DbFormView } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import { uploadFile } from '../../lib/api';
import { CoverPicker } from '../CoverPicker';
import { PageIconMark } from '../PageIconMark';
import { DatabaseButtonIconPicker } from './DatabaseButtonIconPicker';

type Appearance = Pick<DbFormView, 'icon' | 'cover'>;

export function DatabaseFormCover({ cover }: { cover: string }) {
  const image = formCoverImage(cover);
  return <div data-form-cover="" className="qdb-form-cover" aria-hidden="true" style={image ? undefined : { background: cover }}>
    {image && <img src={image.url} alt="" draggable={false} referrerPolicy="no-referrer" style={{ objectPosition: `center ${image.position}%` }} />}
  </div>;
}

export function DatabaseFormIcon({ icon }: { icon: string }) {
  const image = formIconImage(icon);
  return <div data-form-icon="" className="qdb-form-icon" aria-hidden="true">
    {image ? <img src={image} alt="" referrerPolicy="no-referrer" /> : <PageIconMark icon={icon} />}
  </div>;
}

export function DatabaseFormAppearance({ icon, cover, onChange, onUploadState }: Appearance & {
  onChange: (appearance: Appearance) => void;
  onUploadState: (uploading: boolean) => void;
}) {
  const { t } = useI18n();
  const [coverPicker, setCoverPicker] = useState(false);
  const [position, setPosition] = useState<number>();
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const drag = useRef<{ y: number; position: number } | undefined>(undefined);
  const uploadInFlight = useRef(false);
  const coverImage = formCoverImage(cover);
  const repositioning = position !== undefined && !!coverImage;
  const displayedCover = repositioning ? `image:${position}:${coverImage.url}` : cover;

  async function uploadImage(file: File) {
    if (uploadInFlight.current) throw new Error(t('coverPicker.uploading'));
    uploadInFlight.current = true;
    setError('');
    setUploading(true);
    onUploadState(true);
    try {
      return await uploadFile(file);
    } catch (failure) {
      setError(t('dbx.form.imageUploadFailed'));
      throw failure;
    } finally {
      uploadInFlight.current = false;
      setUploading(false);
      onUploadState(false);
    }
  }

  function setCover(next?: string) {
    if (next && !validFormCover(next)) {
      setError(t('dbx.form.invalidCover'));
      return;
    }
    setError('');
    setPosition(undefined);
    onChange({ cover: next });
  }

  return <div className="qdb-form-appearance">
    {displayedCover && <div className={repositioning ? 'qdb-form-cover-dragging' : undefined}
      onPointerDown={repositioning ? (event) => {
        if (event.button !== 0) return;
        drag.current = { y: event.clientY, position };
        event.currentTarget.setPointerCapture(event.pointerId);
      } : undefined}
      onPointerMove={repositioning ? (event) => {
        if (!drag.current) return;
        const { y, position } = drag.current;
        const offset = (y - event.clientY) * 100 / event.currentTarget.clientHeight;
        setPosition(Math.round(Math.max(0, Math.min(100, position + offset))));
      } : undefined}
      onLostPointerCapture={() => { drag.current = undefined; }}>
      <DatabaseFormCover cover={displayedCover} />
    </div>}
    {icon && <DatabaseFormIcon icon={icon} />}
    {repositioning ? <div className="qdb-form-actions">
      <label>{t('dbx.form.coverPosition')}
        <input type="range" min="0" max="100" value={position} onChange={(event) => setPosition(event.currentTarget.valueAsNumber)} />
      </label>
      <button className="modal-btn" type="button" onClick={() => setPosition(undefined)}>{t('dbx.cancel')}</button>
      <button className="modal-btn" type="button" onClick={() => setCover(displayedCover)}>{t('editor.cover.save')}</button>
    </div> : <div className="qdb-form-actions">
      <DatabaseButtonIconPicker key={icon ?? ''} icon={icon ?? ''} imageUrl={formIconImage(icon)}
        label={t(icon ? 'dbx.form.changeIcon' : 'dbx.form.addIcon')} onChange={(value) => onChange({ icon: value || undefined })}
        imagePicker={(select) => <label className="qdb-form-question">{t('dbx.form.uploadIcon')}
          <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" disabled={uploading} onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void uploadImage(file).then(({ url }) => select(`image:${url}`), () => {});
          }} />
        </label>} />
      <button className="modal-btn" type="button" aria-expanded={coverPicker} disabled={uploading}
        onClick={() => setCoverPicker(!coverPicker)}>
        <Image size={15} aria-hidden="true" />{t(cover ? 'editor.cover.change' : 'dbx.form.addCover')}
      </button>
      {coverImage && <button className="modal-btn" type="button" disabled={uploading} onClick={() => {
        setCoverPicker(false);
        setPosition(coverImage.position);
      }}><MoveVertical size={15} aria-hidden="true" />{t('editor.cover.reposition')}</button>}
    </div>}
    {coverPicker && !repositioning && <CoverPicker current={cover} uploadImage={uploadImage}
      onSelect={setCover} onClose={() => setCoverPicker(false)} onRemove={() => setCover()} />}
    {uploading && <p role="status">{t('coverPicker.uploading')}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
