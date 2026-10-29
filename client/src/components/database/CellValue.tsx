import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Paperclip, X } from 'lucide-react';
import type { DbProperty, DbValue } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import './property-editor.css';

export interface CellChoice { id: string; title: string }
interface DisplayProps { property: DbProperty; value: DbValue | undefined; error?: string; choices?: CellChoice[] }
export interface CellEditorProps extends DisplayProps {
  onChange: (value: DbValue) => void;
  readOnly?: boolean;
  onUpload?: (files: File[]) => Promise<string[]>;
}
const COMPUTED = new Set(['formula', 'rollup', 'created_time', 'last_edited_time', 'created_by', 'last_edited_by']);
const listValue = (value: DbValue | undefined): string[] => (Array.isArray(value) ? value : value === null || value === undefined || value === '' ? [] : [value]).map(String);
const textValue = (value: DbValue | undefined) => value === null || value === undefined ? '' : Array.isArray(value) ? value.map(item => item ?? '').join(', ') : String(value);

function safeLink(value: string) {
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined; } catch { return undefined; }
}
function fileName(value: string) {
  try { return decodeURIComponent(new URL(value, window.location.origin).pathname.split('/').filter(Boolean).pop() ?? value); } catch { return value; }
}

export function CellDisplay({ property, value, error, choices = [] }: DisplayProps) {
  const { t, locale } = useI18n();
  if (error) return <span className="qdb-cell-error" title={error} role="status">{t('dbx.cell.formulaError')}</span>;
  if (value === null || value === undefined || value === '') return <span className="qdb-cell-empty" />;
  if (property.type === 'checkbox') return <span className={`qdb-cell-checkbox${value ? ' checked' : ''}`} aria-label={t(value ? 'dbx.cell.checked' : 'dbx.cell.unchecked')}>{value ? <Check size={13} /> : null}</span>;
  if (['select', 'multi_select', 'status'].includes(property.type)) return <span className="qdb-cell-chips">{listValue(value).map(id => {
    const option = property.options?.find(item => item.id === id || item.name === id);
    return <span key={id} className={`qdb-cell-chip qdb-color-${option?.color ?? 'gray'}`}>{option?.name ?? id}</span>;
  })}</span>;
  if (['relation', 'person', 'created_by', 'last_edited_by'].includes(property.type)) return <span className="qdb-cell-chips">{listValue(value).map(id => <span key={id} className="qdb-cell-chip qdb-color-gray">{choices.find(item => item.id === id)?.title || t(property.type === 'relation' ? 'dbx.cell.unavailableRelation' : 'dbx.cell.unknownPerson')}</span>)}</span>;
  if (property.type === 'file') return <span className="qdb-cell-files">{listValue(value).map(url => <a key={url} href={safeLink(url)} target="_blank" rel="noopener noreferrer" onClick={event => event.stopPropagation()}><Paperclip size={13} />{fileName(url)}</a>)}</span>;
  if (property.type === 'number' && typeof value === 'number' && Number.isFinite(value)) {
    const format = property.numberFormat;
    return <span className="qdb-cell-number">{new Intl.NumberFormat(locale, format === 'percent' ? { style: 'percent', maximumFractionDigits: 4 } : format === 'currency' ? { style: 'currency', currency: locale === 'ko' ? 'KRW' : 'USD', maximumFractionDigits: 2 } : { maximumFractionDigits: 8 }).format(value)}</span>;
  }
  if (['date', 'created_time', 'last_edited_time'].includes(property.type)) {
    const date = new Date(textValue(value));
    return <span>{Number.isNaN(date.getTime()) ? textValue(value) : new Intl.DateTimeFormat(locale, property.type === 'date' ? { dateStyle: 'medium' } : { dateStyle: 'medium', timeStyle: 'short' }).format(date)}</span>;
  }
  if (property.type === 'url') return <a className="qdb-cell-link" href={safeLink(textValue(value))} target="_blank" rel="noopener noreferrer" onClick={event => event.stopPropagation()}>{textValue(value)}</a>;
  if (property.type === 'email') return <a className="qdb-cell-link" href={`mailto:${encodeURIComponent(textValue(value))}`} onClick={event => event.stopPropagation()}>{textValue(value)}</a>;
  if (property.type === 'phone_number') return <a className="qdb-cell-link" href={`tel:${textValue(value).replace(/[^\d+*#(),; -]/g, '')}`} onClick={event => event.stopPropagation()}>{textValue(value)}</a>;
  return <span className="qdb-cell-text">{textValue(value)}</span>;
}

function TextCell({ property, value, onChange }: CellEditorProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState({ editing: false, text: '', dirty: false });
  const [error, setError] = useState('');
  const composing = useRef(false), cancelled = useRef(false);
  const numeric = property.type === 'number';
  const initialText = numeric && typeof value === 'number' && property.numberFormat === 'percent' ? String(value * 100) : textValue(value);
  const commit = () => {
    if (!cancelled.current && draft.dirty) {
      let next: DbValue = draft.text;
      if (numeric) {
        const number = Number(draft.text);
        if (draft.text.trim() && !Number.isFinite(number)) { setError(t('dbx.cell.invalidNumber')); setDraft(current => ({ ...current, editing: true })); return; }
        next = draft.text.trim() ? number / (property.numberFormat === 'percent' ? 100 : 1) : null;
      }
      if (next !== value) onChange(next);
    }
    cancelled.current = false; setError(''); setDraft({ editing: false, text: '', dirty: false });
  };
  return <span className="qdb-cell-edit-wrap" onClick={event => event.stopPropagation()}><input className={`qdb-cell-input${error ? ' invalid' : ''}`} aria-label={property.name} aria-invalid={!!error}
    value={draft.editing ? draft.text : initialText} inputMode={numeric ? 'decimal' : undefined} maxLength={property.type === 'title' ? 1000 : 10000}
    placeholder={property.type === 'title' ? t('common.untitled') : ''}
    onFocus={() => { cancelled.current = false; setDraft({ editing: true, text: initialText, dirty: false }); }}
    onChange={event => { setError(''); setDraft({ editing: true, text: event.target.value, dirty: true }); }}
    onBlur={commit} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
    onKeyDown={event => {
      if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); event.currentTarget.blur(); }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelled.current = true; setDraft({ editing: false, text: '', dirty: false }); event.currentTarget.blur(); }
    }} />{numeric && property.numberFormat === 'percent' && <span className="qdb-cell-unit">%</span>}{error && <span className="qdb-cell-error" role="alert">{error}</span>}</span>;
}

function ChoicePicker({ property, value, choices, onChange, onClose }: { property: DbProperty; value: DbValue | undefined; choices: CellChoice[]; onChange: (value: DbValue) => void; onClose: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null), origin = useRef(document.activeElement as HTMLElement | null), composing = useRef(false);
  const [selected, setSelected] = useState(() => listValue(value));
  const [query, setQuery] = useState('');
  const filtered = choices.filter(choice => choice.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const unavailable = selected.filter(id => !choices.some(choice => choice.id === id));
  useEffect(() => {
    const element = dialog.current!, previous = origin.current;
    element.showModal();
    return () => { element.close(); if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  const toggle = (id: string, checked: boolean) => setSelected(current => checked ? [...new Set([...current, id])] : current.filter(item => item !== id));
  return createPortal(<dialog ref={dialog} className="qdb-cell-picker" aria-label={property.name}
    onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!composing.current) onClose(); }}
    onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}>
    <header><strong>{property.name}</strong><button type="button" className="qdb-property-icon-button" onClick={onClose} aria-label={t('dbx.property.close')}><X size={17} /></button></header>
    <input autoFocus className="qdb-cell-choice-search" aria-label={t('dbx.cell.searchChoices')} value={query} onChange={event => setQuery(event.target.value)} placeholder={t('dbx.cell.searchChoices')} />
    <div className="qdb-cell-choice-list">{filtered.map(choice => <label key={choice.id}><input type="checkbox" checked={selected.includes(choice.id)} onChange={event => toggle(choice.id, event.target.checked)} /><span>{choice.title || t('common.untitled')}</span></label>)}
      {unavailable.map(id => <label key={id}><input type="checkbox" checked onChange={() => toggle(id, false)} /><span>{t(property.type === 'relation' ? 'dbx.cell.unavailableRelation' : 'dbx.cell.unknownChoice')}</span></label>)}
      {!filtered.length && !unavailable.length && <p>{t('dbx.cell.noChoices')}</p>}
    </div>
    <footer><button type="button" onClick={() => setSelected([])}>{t('dbx.cell.clear')}</button><button type="button" className="qdb-property-primary" onClick={() => { onChange(selected); onClose(); }}>{t('dbx.cell.done')}</button></footer>
  </dialog>, document.body);
}

function FileCell({ property, value, onChange, onUpload }: CellEditorProps) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const latest = useRef(value);
  useEffect(() => { latest.current = value; }, [value]);
  const upload = async (files: File[]) => {
    if (!onUpload || !files.length || busy) return;
    setBusy(true); setError('');
    try { const urls = await onUpload(files); onChange([...new Set([...listValue(latest.current), ...urls])]); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('dbx.cell.uploadFailed')); }
    finally { setBusy(false); }
  };
  return <span className="qdb-cell-file-editor" onClick={event => event.stopPropagation()}>{listValue(value).map(url => <span key={url} className="qdb-cell-file-item"><a href={safeLink(url)} target="_blank" rel="noopener noreferrer">{fileName(url)}</a><button type="button" aria-label={t('dbx.cell.removeFile')} disabled={busy} onClick={() => onChange(listValue(value).filter(item => item !== url))}><X size={12} /></button></span>)}
    {onUpload && <label className={`qdb-cell-upload${busy ? ' busy' : ''}`}><Paperclip size={13} />{t(busy ? 'dbx.cell.uploading' : 'dbx.cell.attach')}<input type="file" multiple aria-label={`${property.name} ${t('dbx.cell.attach')}`} disabled={busy} onChange={event => { const files = Array.from(event.target.files ?? []); event.target.value = ''; void upload(files); }} /></label>}
    {error && <span className="qdb-cell-error" role="alert">{error}</span>}
  </span>;
}

export function CellEditor({ property, value, error, choices = [], readOnly = false, onChange, onUpload }: CellEditorProps) {
  const { t } = useI18n();
  const [picker, setPicker] = useState(false);
  if (readOnly || COMPUTED.has(property.type)) return <CellDisplay property={property} value={value} error={error} choices={choices} />;
  if (['title', 'text', 'number', 'url', 'email', 'phone_number'].includes(property.type)) return <TextCell property={property} value={value} onChange={onChange} />;
  if (property.type === 'checkbox') return <input className="qdb-cell-checkbox-input" type="checkbox" aria-label={property.name} checked={!!value} onClick={event => event.stopPropagation()} onChange={event => onChange(event.target.checked)} />;
  if (property.type === 'date') return <input className="qdb-cell-input qdb-cell-date" type="date" aria-label={property.name} value={textValue(value).slice(0, 10)} onClick={event => event.stopPropagation()} onChange={event => onChange(event.target.value || null)} />;
  if (property.type === 'select' || property.type === 'status') return <select className="qdb-cell-select" aria-label={property.name} value={textValue(value)} onClick={event => event.stopPropagation()} onChange={event => onChange(event.target.value || null)}>
    <option value="">{t('dbx.cell.empty')}</option>{property.options?.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
  </select>;
  if (property.type === 'file') return <FileCell property={property} value={value} onChange={onChange} onUpload={onUpload} />;
  if (['multi_select', 'person', 'relation'].includes(property.type)) {
    const items = property.type === 'multi_select' ? (property.options ?? []).map(option => ({ id: option.id, title: option.name })) : choices;
    return <><button type="button" className="qdb-cell-choice-trigger" aria-label={property.name} aria-haspopup="dialog" aria-expanded={picker} onClick={event => { event.stopPropagation(); setPicker(true); }}><CellDisplay property={property} value={value} choices={choices} />{!listValue(value).length && <span className="qdb-cell-placeholder">{t('dbx.cell.empty')}</span>}<ChevronDown size={12} /></button>
      {picker && <ChoicePicker property={property} value={value} choices={items} onChange={onChange} onClose={() => setPicker(false)} />}</>;
  }
  return <CellDisplay property={property} value={value} error={error} choices={choices} />;
}
