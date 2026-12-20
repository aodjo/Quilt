import { PageIconMark } from '../PageIconMark';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronLeft, Copy, File, LoaderCircle, MapPin, Minus, Palette, Paperclip, Plus, Search, Settings2, X } from 'lucide-react';
import { DATABASE_OPTION_COLORS } from '../../../../worker/src/lib/database-types';
import type {
  DbOption,
  DbOptionColor,
  DbProperty,
  DbRelationOption,
  DbStatusCategory,
  DbValue,
} from '../../../../worker/src/lib/database-types';
import { splitDatabaseDate } from '../../../../worker/src/lib/database-date';
import { formUploadName } from '../../../../worker/src/lib/database-form-files';
import { databasePlace } from '../../../../worker/src/lib/database-place';
import {
  DATABASE_STATUS_CATEGORIES,
  databaseStatusCheckboxState,
  nextDatabaseStatusCheckboxValue,
  statusCategoryForOption,
} from '../../../../worker/src/lib/database-status';
import { useI18n } from '../../i18n';
import type { DbRelationCreateRequest } from '../../lib/api';
import { formatDatabaseRollupDuration } from '../../lib/databaseCells';
import { DatabaseButtonCell, type RunDatabaseButton } from './DatabaseButtonCell';
import { DatabasePlaceInput } from './DatabasePlaceInput';
import { RelationPicker } from './RelationPicker';
import type { RelationDisplayConfiguration } from './RelationDisplaySettings';
import './cell-editor.css';

export interface CellChoice extends DbRelationOption {
  color?: DbOptionColor;
}
type PickerChoice = CellChoice & { statusCategory?: DbStatusCategory };
interface DisplayProps {
  property: DbProperty;
  value: DbValue | undefined;
  error?: string;
  choices?: CellChoice[];
  statusDisplay?: 'checkbox';
  interactive?: boolean;
  onOpenRelatedPage?: (property: DbProperty, rowId: string) => void;
}
type Direction = 'next' | 'previous' | 'down' | 'up';
export type ChangeOptionColor = (propertyId: string, optionId: string, color: DbOptionColor) => Promise<unknown>;
export type UpdateRelationDisplay = (propertyId: string, databaseId: string, configuration: RelationDisplayConfiguration) => Promise<unknown>;
export type CreateRelationPage = (rowId: string, propertyId: string, body: DbRelationCreateRequest) => Promise<void>;
export interface CellEditorProps extends DisplayProps {
  onChange: (value: DbValue) => void | Promise<unknown>;
  onRunButton?: RunDatabaseButton;
  readOnly?: boolean;
  showRelationLinks?: boolean;
  onUpload?: (files: File[]) => Promise<string[]>;
  onCreateOption?: (name: string) => Promise<DbOption>;
  onEditStatusProperty?: () => void;
  onChangeOptionColor?: ChangeOptionColor;
  onUpdateRelationDisplay?: UpdateRelationDisplay;
  onCreateRelationPage?: (body: DbRelationCreateRequest) => Promise<void>;
  editing?: boolean;
  initialInput?: string;
  pageIcon?: string;
  subItemCount?: number;
  onEditingChange?: (editing: boolean) => void;
  onNavigate?: (direction: Direction) => void;
  onValidationError?: (message: string) => void;
  tabIndex?: number;
}
const COMPUTED = new Set([
  'formula',
  'rollup',
  'unique_id',
  'button',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
]);
const TEXT = new Set(['title', 'text', 'number', 'url', 'email', 'phone_number']);
const OPTIONS = new Set(['select', 'status', 'multi_select']);
const listValue = (value: DbValue | undefined): string[] =>
  (Array.isArray(value)
    ? value
    : value === null || value === undefined || value === ''
      ? []
      : [value]
  ).map(String);
const textValue = (value: DbValue | undefined) =>
  value === null || value === undefined
    ? ''
    : Array.isArray(value)
      ? value.map((item) => item ?? '').join(', ')
      : String(value);
const composing = (event: KeyboardEvent) => event.nativeEvent.isComposing || event.keyCode === 229;
function safeLink(value: string) {
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}
function fileName(value: string) {
  try {
    const key = new URL(value, window.location.origin).pathname.split('/').filter(Boolean).pop() ?? value;
    return formUploadName(key) ?? decodeURIComponent(key);
  } catch {
    return value;
  }
}
function localDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return new Date(value);
  const result = new Date(0);
  result.setHours(0, 0, 0, 0);
  result.setFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return result;
}

function statusCheckboxLabel(property: DbProperty, value: DbValue | undefined, t: ReturnType<typeof useI18n>['t']) {
  const option = property.options?.find(({ id, name }) => id === value || name === value);
  const status = option?.name ?? t(listValue(value).length ? 'dbx.cell.unknownChoice' : 'dbx.cell.empty');
  return t('dbx.cell.statusCheckboxLabel', { name: property.name, status });
}

function StatusCheckboxMark({ checked }: { checked: boolean | 'mixed' }) {
  const state = checked === 'mixed' ? ' mixed' : checked ? ' checked' : '';
  return (
    <span className={`qdb-cell-checkbox${state}`} aria-hidden="true">
      {checked === 'mixed' ? <Minus size={13} /> : checked && <Check size={13} />}
    </span>
  );
}

function CopyableId({ value }: { value: string }) {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState<'copied' | 'error'>();

  useEffect(() => {
    if (!feedback) return;
    const timeout = window.setTimeout(() => setFeedback(undefined), 1600);
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback('copied');
    } catch {
      setFeedback('error');
    }
  };
  const notice = feedback === 'copied' ? t('dbx.cell.idCopied')
    : feedback === 'error' ? t('dbx.cell.idCopyFailed') : '';
  const label = t('dbx.cell.copyId');

  return (
    <span className="qdb-id-value">
      <span className="qdb-cell-text">{value}</span>
      <button type="button" className="qdb-id-copy" data-copy-database-id=""
        aria-label={label} title={notice || label}
        data-feedback={feedback}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.stopPropagation();
          void copy();
        }}>
        {feedback === 'copied' ? <Check size={14} aria-hidden="true" />
          : feedback === 'error' ? <X size={14} aria-hidden="true" />
          : <Copy size={14} aria-hidden="true" />}
      </button>
      <span className="qdb-id-copy-notice" role="status">{notice}</span>
    </span>
  );
}

function RelationDisplayValues({ values, position }: { values: DbRelationOption['displayValues']; position: 'before' | 'after' }) {
  if (!values?.length) return null;
  return (
    <span className="qdb-relation-display-values" data-position={position}>
      {values.map(({ property, value, choices }) => (
        <span key={property.id} className="qdb-relation-display-value" title={property.name}>
          <CellDisplay property={property} value={value} choices={choices} interactive={false} />
        </span>
      ))}
    </span>
  );
}

function RelationDisplayLabel({ choice, children }: { choice?: CellChoice; children: ReactNode }) {
  const titleIndex = choice?.titleIndex ?? 0;
  const values = choice?.displayValues;
  return <>
    {titleIndex > 0 && <RelationDisplayValues values={values?.slice(0, titleIndex)} position="before" />}
    {children}
    <RelationDisplayValues values={titleIndex ? values?.slice(titleIndex) : values} position="after" />
  </>;
}

export function CellDisplay({
  property, value, error, choices = [], statusDisplay, interactive = true, onOpenRelatedPage,
}: DisplayProps) {
  const { t, locale } = useI18n();
  if (error)
    return (
      <span className="qdb-cell-error" title={error} role="status">
        {t('dbx.cell.formulaError')}
      </span>
    );
  if (property.type === 'checkbox')
    return (
      <span
        className={`qdb-cell-checkbox${value ? ' checked' : ''}`}
        aria-label={t(value ? 'dbx.cell.checked' : 'dbx.cell.unchecked')}
      >
        {value ? <Check size={13} /> : null}
      </span>
    );
  if (property.type === 'status' && statusDisplay === 'checkbox') {
    const checked = databaseStatusCheckboxState(property, value ?? null);
    const label = statusCheckboxLabel(property, value, t);
    return (
      <span
        className="qdb-cell-status-checkbox qdb-cell-status-checkbox-readonly"
        role="checkbox"
        aria-checked={checked}
        aria-readonly="true"
        aria-label={label}
        title={label}
      >
        <StatusCheckboxMark checked={checked} />
      </span>
    );
  }
  if (value === null || value === undefined || value === '')
    return property.type === 'title' ? (
      <span className="qdb-cell-text qdb-cell-untitled">{t('common.untitled')}</span>
    ) : (
      <span className="qdb-cell-empty" />
    );
  if (OPTIONS.has(property.type))
    return (
      <span className="qdb-cell-chips">
        {listValue(value).map((id) => {
          const option = property.options?.find((item) => item.id === id || item.name === id);
          return (
            <span key={id} className={`qdb-cell-chip qdb-color-${option?.color ?? 'gray'}`}>
              {option?.name ?? id}
            </span>
          );
        })}
      </span>
    );
  if (property.type === 'relation') {
    const hidden = new Set(property.relation?.hiddenRowIds);
    const references = listValue(value).filter((id) => !hidden.has(id));
    if (!references.length) return <span className="qdb-cell-empty" />;
    return (
      <span className="qdb-cell-chips">
        {references.map((id) => {
          const choice = choices.find((item) => item.id === id);
          const title = choice ? choice.title || t('common.untitled') : t('dbx.cell.unavailableRelation');
          return (
            <span key={id} className="qdb-relation-value">
              <RelationDisplayLabel choice={choice}>
                {interactive && choice && onOpenRelatedPage ? (
                  <button type="button" className="qdb-cell-chip qdb-color-gray qdb-row-relation-link"
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenRelatedPage(property, id);
                    }}>
                    {title}
                  </button>
                ) : <span className={`qdb-cell-chip qdb-color-${choice?.color ?? 'gray'}`}>{title}</span>}
              </RelationDisplayLabel>
            </span>
          );
        })}
      </span>
    );
  }
  if (['person', 'created_by', 'last_edited_by'].includes(property.type))
    return (
      <span className="qdb-cell-chips">
        {listValue(value).map((id) => {
          const choice = choices.find((item) => item.id === id);
          return (
            <span key={id} className={`qdb-cell-chip qdb-color-${choice?.color ?? 'gray'}`}>
              {choice?.title || t('dbx.cell.unknownPerson')}
            </span>
          );
        })}
      </span>
    );
  if (property.type === 'place') {
    const place = databasePlace(value);
    return place ? <span className="qdb-place-cell" title={place[1]}><MapPin size={14} aria-hidden="true" />{place[0]}</span> : null;
  }
  if (property.type === 'file')
    return (
      <span className="qdb-cell-files">
        {listValue(value).map((url) => {
          const name = fileName(url);
          const content = <><Paperclip size={13} aria-hidden="true" />{name}</>;
          return interactive ? (
            <a key={url} href={safeLink(url)} target="_blank" rel="noopener noreferrer"
              onClick={(event) => event.stopPropagation()}>
              {content}
            </a>
          ) : <span className="qdb-cell-file-label" key={url}>{content}</span>;
        })}
      </span>
    );
  if (property.type === 'number' && typeof value === 'number' && Number.isFinite(value)) {
    const format = property.numberFormat;
    return (
      <span className="qdb-cell-number">
        {new Intl.NumberFormat(
          locale,
          format === 'percent'
            ? { style: 'percent', maximumFractionDigits: 4 }
            : format === 'currency'
              ? {
                  style: 'currency',
                  currency: locale === 'ko' ? 'KRW' : 'USD',
                  maximumFractionDigits: 2,
                }
              : { maximumFractionDigits: 8 },
        ).format(value)}
      </span>
    );
  }
  if (property.type === 'rollup' && property.rollup?.aggregation === 'date_range') {
    const duration = formatDatabaseRollupDuration(value, locale);
    return duration ? <span className="qdb-cell-text">{duration}</span> : <span className="qdb-cell-empty" />;
  }
  if (['date', 'created_time', 'last_edited_time'].includes(property.type)) {
    const format = (source: string) => {
      const date = localDate(source);
      return Number.isNaN(date.getTime())
        ? source
        : new Intl.DateTimeFormat(
            locale,
            source.includes('T')
              ? { dateStyle: 'medium', timeStyle: 'short' }
              : { dateStyle: 'medium' },
          ).format(date);
    };
    const [start, end] = splitDatabaseDate(value);
    return (
      <span className="qdb-cell-date-label">
        {end ? `${format(start)} – ${format(end)}` : format(start)}
      </span>
    );
  }
  if (interactive && property.type === 'url')
    return (
      <a
        className="qdb-cell-link"
        href={safeLink(textValue(value))}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => event.stopPropagation()}
      >
        {textValue(value)}
      </a>
    );
  if (interactive && property.type === 'email')
    return (
      <a
        className="qdb-cell-link"
        href={`mailto:${encodeURIComponent(textValue(value))}`}
        onClick={(event) => event.stopPropagation()}
      >
        {textValue(value)}
      </a>
    );
  if (interactive && property.type === 'phone_number')
    return (
      <a
        className="qdb-cell-link"
        href={`tel:${textValue(value).replace(/[^\d+*#(),; -]/g, '')}`}
        onClick={(event) => event.stopPropagation()}
      >
        {textValue(value)}
      </a>
    );
  return <span className="qdb-cell-text">{textValue(value)}</span>;
}

type Finish = (restoreFocus?: boolean, direction?: Direction) => void;
interface InvalidDraft {
  text: string;
  error: string;
}
function TextEditor({
  property,
  value,
  onChange,
  finish,
  initialDraft,
  onInvalid,
  onClear,
  initialInput,
}: CellEditorProps & {
  finish: Finish;
  initialDraft?: InvalidDraft;
  onInvalid: (draft: InvalidDraft) => void;
  onClear: () => void;
}) {
  const { t } = useI18n(),
    numeric = property.type === 'number',
    multiline = property.type === 'title' || property.type === 'text';
  const input = useRef<HTMLInputElement | HTMLTextAreaElement>(null),
    inComposition = useRef(false),
    blurAfterComposition = useRef(false),
    finished = useRef(false);
  const [baseline] = useState(() =>
    numeric && typeof value === 'number' && property.numberFormat === 'percent'
      ? String(value * 100)
      : textValue(value),
  );
  const [startedWithInput] = useState(initialInput !== undefined);
  const [draft, setDraft] = useState(initialInput ?? initialDraft?.text ?? baseline),
    [error, setError] = useState(initialInput === undefined ? (initialDraft?.error ?? '') : '');
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
    if (startedWithInput && input.current)
      input.current.setSelectionRange(input.current.value.length, input.current.value.length);
    else input.current?.select();
  }, [startedWithInput]);
  useLayoutEffect(() => {
    if (input.current instanceof HTMLTextAreaElement) {
      input.current.style.height = '0px';
      input.current.style.height = `${Math.min(320, Math.max(24, input.current.scrollHeight))}px`;
    }
  }, [draft]);
  const commit = (restore = true, direction?: Direction) => {
    if (finished.current || inComposition.current) return false;
    let next: DbValue = draftRef.current;
    if (numeric) {
      let normalized = draftRef.current.trim().replace(/[,\s]/g, '');
      if (property.numberFormat === 'percent') normalized = normalized.replace(/%$/, '');
      const number = Number(normalized);
      if (
        normalized &&
        (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(normalized) ||
          !Number.isFinite(number))
      ) {
        const message = t('dbx.cell.invalidNumber');
        setError(message);
        onInvalid({ text: draftRef.current, error: message });
        requestAnimationFrame(() => {
          if (
            input.current?.isConnected &&
            (document.activeElement === document.body ||
              input.current.parentElement?.contains(document.activeElement))
          )
            input.current.focus({ preventScroll: true });
        });
        return false;
      }
      next = normalized ? number / (property.numberFormat === 'percent' ? 100 : 1) : null;
    }
    finished.current = true;
    onClear();
    if ((draftRef.current !== baseline || startedWithInput || !!initialDraft) && next !== value)
      onChange(next);
    finish(restore, direction);
    return true;
  };
  const keyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    event.stopPropagation();
    if (inComposition.current || composing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      finished.current = true;
      onClear();
      finish(true);
    } else if (event.key === 'Enter' && !(multiline && event.shiftKey)) {
      event.preventDefault();
      commit(true, 'down');
    } else if (event.key === 'Tab') {
      event.preventDefault();
      commit(false, event.shiftKey ? 'previous' : 'next');
    }
  };
  const shared = {
    className: `qdb-cell-input${error ? ' invalid' : ''}`,
    'aria-label': property.name,
    'aria-invalid': !!error,
    value: draft,
    maxLength: property.type === 'title' ? 1000 : 20000,
    placeholder: property.type === 'title' ? t('common.untitled') : '',
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      draftRef.current = event.target.value;
      setDraft(event.target.value);
      setError('');
    },
    onBlur: () => {
      if (inComposition.current) blurAfterComposition.current = true;
      else commit(false);
    },
    onKeyDown: keyDown,
    onCompositionStart: () => {
      inComposition.current = true;
    },
    onCompositionEnd: () => {
      inComposition.current = false;
      if (blurAfterComposition.current) {
        blurAfterComposition.current = false;
        requestAnimationFrame(() => {
          if (input.current?.isConnected) commit(false);
        });
      }
    },
  };
  return (
    <div className="qdb-cell-edit-wrap" onClick={(event) => event.stopPropagation()}>
      {multiline ? (
        <textarea
          {...shared}
          rows={1}
          ref={(element) => {
            input.current = element;
          }}
        />
      ) : (
        <input
          {...shared}
          inputMode={numeric ? 'decimal' : undefined}
          ref={(element) => {
            input.current = element;
          }}
        />
      )}
      {numeric && property.numberFormat === 'percent' && <span className="qdb-cell-unit">%</span>}
      {error && (
        <span className="qdb-cell-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

function CellPopover({
  anchor,
  name,
  onClose,
  onNavigate,
  children,
}: {
  anchor: RefObject<HTMLDivElement | null>;
  name: string;
  onClose: (restore: boolean) => void;
  onNavigate: (direction: Direction) => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null),
    close = useRef(onClose),
    outside = useRef(false);
  useLayoutEffect(() => {
    close.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const element = panel.current,
      target = anchor.current;
    if (!element || !target) return;
    let live = true;
    const place = () => {
      if (!live || !target.isConnected) return;
      const rect = target.getBoundingClientRect(),
        viewport = window.visualViewport;
      const leftEdge = viewport?.offsetLeft ?? 0,
        topEdge = viewport?.offsetTop ?? 0,
        width = viewport?.width ?? innerWidth,
        height = viewport?.height ?? innerHeight;
      if (
        rect.bottom < topEdge ||
        rect.top > topEdge + height ||
        rect.right < leftEdge ||
        rect.left > leftEdge + width
      ) {
        close.current(false);
        return;
      }
      element.style.width = `${Math.min(Math.max(280, rect.width), 340, width - 16)}px`;
      element.style.maxHeight = `${Math.max(0, height - 16)}px`;
      const box = element.getBoundingClientRect(),
        below = rect.bottom + 4,
        above = rect.top - box.height - 4;
      element.style.left = `${Math.max(leftEdge + 8, Math.min(leftEdge + width - box.width - 8, rect.left))}px`;
      element.style.top = `${Math.max(topEdge + 8, Math.min(topEdge + height - box.height - 8, below + box.height <= topEdge + height - 8 || above < topEdge + 8 ? below : above))}px`;
    };
    const pointer = (event: PointerEvent) => {
      outside.current =
        event.target instanceof Node &&
        !element.contains(event.target) &&
        !target.contains(event.target);
    };
    const toggle = () => {
      if (live && !element.matches(':popover-open')) close.current(!outside.current);
    };
    element.dataset.theme =
      target.closest('[data-theme]')?.getAttribute('data-theme') ??
      document.documentElement.getAttribute('data-theme') ??
      'light';
    element.showPopover();
    place();
    element.querySelector<HTMLElement>('[data-initial-focus]')?.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(element);
    observer.observe(target);
    document.addEventListener('pointerdown', pointer, true);
    element.addEventListener('toggle', toggle);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    return () => {
      live = false;
      observer.disconnect();
      document.removeEventListener('pointerdown', pointer, true);
      element.removeEventListener('toggle', toggle);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
      if (element.matches(':popover-open')) element.hidePopover();
    };
  }, [anchor]);
  return createPortal(
    <div
      ref={panel}
      popover="auto"
      role="dialog"
      aria-label={name}
      className="qdb-cell-popover"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.defaultPrevented || composing(event)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose(true);
        }
        if (event.key === 'Tab') {
          event.preventDefault();
          onNavigate(event.shiftKey ? 'previous' : 'next');
        }
      }}
    >
      {children}
    </div>,
    anchor.current?.closest('dialog[open]') ?? document.body,
  );
}

function ChoiceEditor({
  property,
  value,
  choices = [],
  onChange,
  onCreateOption,
  onEditStatusProperty,
  onChangeOptionColor,
  finish,
}: CellEditorProps & { finish: Finish }) {
  const { t } = useI18n(),
    id = useId(),
    search = useRef<HTMLInputElement>(null),
    colorChoices = useRef<HTMLDivElement>(null),
    mounted = useRef(true),
    creating = useRef(false);
  const [query, setQuery] = useState(''),
    [highlight, setHighlight] = useState(0),
    [selected, setSelected] = useState(() => listValue(value));
  const [colorOptionId, setColorOptionId] = useState<string>();
  const [created, setCreated] = useState<DbOption[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const multiple = !['select', 'status'].includes(property.type);
  const tags = property.type === 'multi_select';
  const status = property.type === 'status';
  const options: PickerChoice[] = OPTIONS.has(property.type)
    ? [
        ...(property.options ?? []),
        ...created.filter((option) => !property.options?.some((entry) => entry.id === option.id)),
      ].map((option) => ({
        id: option.id,
        title: option.name,
        color: option.color,
        ...(status && { statusCategory: statusCategoryForOption(option) }),
      }))
    : choices;
  const filtered = options.filter((option) =>
    option.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  const colorOption = onChangeOptionColor && options.find((option) => option.id === colorOptionId);
  const showingColors = !!colorOption;
  const unavailable = !query
    ? selected
        .filter((key) => !options.some((option) => option.id === key))
        .map((key) => ({
          id: key,
          title: t('dbx.cell.unknownChoice'),
          color: 'gray' as const,
        }))
    : [];
  const sections = status
    ? DATABASE_STATUS_CATEGORIES.map((category) => ({
        category,
        options: filtered.filter((option) => option.statusCategory === category),
      })).filter(({ options }) => options.length)
    : [];
  const ungrouped = status ? unavailable : [...filtered, ...unavailable];
  const visible = [...sections.flatMap((section) => section.options), ...ungrouped];
  const positions = new Map(visible.map((option, index) => [option.id, index]));
  const editStatusProperty = status ? onEditStatusProperty : undefined;
  const currentStatus = status ? options.find(({ id }) => id === selected[0]) : undefined;
  const canCreate =
    (property.type === 'select' || tags) &&
    !!onCreateOption &&
    !!query.trim() &&
    query.trim().length <= 100 &&
    !options.some(
      (option) => option.title.toLocaleLowerCase() === query.trim().toLocaleLowerCase(),
    );
  const count = visible.length + (canCreate || editStatusProperty ? 1 : 0),
    at = Math.min(highlight, Math.max(0, count - 1));
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    document.getElementById(`${id}-${at}`)?.scrollIntoView({ block: 'nearest' });
  }, [id, at, showingColors]);
  useLayoutEffect(() => {
    if (showingColors) colorChoices.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
    else search.current?.focus({ preventScroll: true });
  }, [showingColors]);
  const removeSelection = (key: string) => {
    const next = selected.filter((item) => item !== key);
    setSelected(next);
    onChange(next);
    setError('');
  };
  const choose = (key: string) => {
    if (multiple && selected.includes(key)) {
      if (!tags) removeSelection(key);
      return;
    }
    const next = multiple ? [...selected, key] : [key];
    setSelected(next);
    onChange(multiple ? next : key);
    setError('');
    if (!multiple) finish(true);
  };
  const canEditColor = (key: string) =>
    !!onChangeOptionColor && OPTIONS.has(property.type) && options.some(({ id }) => id === key);
  const openColors = (key: string) => {
    setError('');
    setColorOptionId(key);
  };
  const activateOption = (key: string) => {
    if (!multiple && selected.includes(key) && canEditColor(key)) openColors(key);
    else choose(key);
  };
  const changeColor = async (color: DbOptionColor) => {
    if (!colorOption || !onChangeOptionColor || busy) return;
    if (color === colorOption.color) {
      setColorOptionId(undefined);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onChangeOptionColor(property.id, colorOption.id, color);
      if (mounted.current) setColorOptionId(undefined);
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const create = async () => {
    if (!canCreate || creating.current || !onCreateOption) return;
    creating.current = true;
    setBusy(true);
    setError('');
    try {
      const option = await onCreateOption(query.trim());
      if (!mounted.current) return;
      setCreated((current) => [...current, option]);
      choose(option.id);
      setQuery('');
      setHighlight(0);
    } catch (cause) {
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : t('dbx.cell.createFailed'));
    } finally {
      creating.current = false;
      if (mounted.current) {
        setBusy(false);
        search.current?.focus();
      }
    }
  };
  const keyboard = (event: KeyboardEvent<HTMLInputElement>) => {
    if (composing(event)) return;
    if (event.key === 'Backspace' && !busy && tags && !query && selected.length) {
      event.preventDefault();
      removeSelection(selected[selected.length - 1]);
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlight((current) =>
        count ? (current + (event.key === 'ArrowDown' ? 1 : -1) + count) % count : 0,
      );
    }
    if (event.key === 'Home' && event.ctrlKey) {
      event.preventDefault();
      setHighlight(0);
    }
    if (event.key === 'End' && event.ctrlKey) {
      event.preventDefault();
      setHighlight(Math.max(0, count - 1));
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!busy) {
        const option = visible[at];
        if (event.altKey) {
          if (option && canEditColor(option.id)) openColors(option.id);
        } else if (option) activateOption(option.id);
        else if (canCreate) void create();
        else editStatusProperty?.();
      }
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      finish(false, event.shiftKey ? 'previous' : 'next');
    }
  };
  const renderOption = (option: CellChoice) => {
    const index = positions.get(option.id);
    const colorEditable = canEditColor(option.id);
    const chosen = selected.includes(option.id);
    return (
      <div key={option.id} role="presentation" className="qdb-cell-option-row"
        onMouseEnter={() => setHighlight(index ?? 0)}>
        <button
          type="button"
          role="option"
          id={`${id}-${index}`}
          aria-selected={chosen}
          title={colorEditable && chosen && !multiple ? t('dbx.cell.optionColors') : undefined}
          className={`qdb-cell-option${at === index ? ' active' : ''}`}
          disabled={busy}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => activateOption(option.id)}
        >
          <span className={`qdb-cell-chip qdb-color-${option.color ?? 'gray'}`}>
            {option.title || t('common.untitled')}
          </span>
          {chosen && <Check size={15} aria-hidden="true" />}
        </button>
        {colorEditable && !status && (
          <button type="button" className="qdb-cell-option-colors"
            title={t('dbx.cell.changeOptionColor', { name: option.title })}
            aria-hidden="true" tabIndex={-1} disabled={busy}
            onMouseDown={(event) => event.preventDefault()} onClick={() => openColors(option.id)}>
            <Palette size={15} />
          </button>
        )}
      </div>
    );
  };
  if (colorOption) {
    const currentColor = colorOption.color ?? 'gray';
    const back = () => {
      setError('');
      setColorOptionId(undefined);
    };
    return (
      <div
        role="group"
        aria-label={t('dbx.cell.optionColors')}
        aria-busy={busy || undefined}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            if (!busy) back();
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            const buttons = Array.from(colorChoices.current?.querySelectorAll('button') ?? []);
            const index = buttons.findIndex((button) => button === event.target);
            if (index < 0) return;
            event.preventDefault();
            buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
          }
        }}
      >
        <div className="qdb-cell-option-color-header">
          <button type="button" aria-label={t('dbx.cell.backToOptions')} disabled={busy} onClick={back}>
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <span className={`qdb-cell-chip qdb-color-${currentColor}`}>{colorOption.title}</span>
        </div>
        <div className="qdb-cell-choice-list qdb-cell-option-color-list" ref={colorChoices}>
          {DATABASE_OPTION_COLORS.map((color) => (
            <button key={color} type="button" className="qdb-cell-option"
              aria-pressed={color === currentColor} aria-disabled={busy || undefined}
              onClick={() => void changeColor(color)}>
              <span className={`qdb-cell-option-swatch qdb-color-${color}`} aria-hidden="true" />
              <span>{t(`dbx.property.color.${color}`)}</span>
              {color === currentColor && <Check size={15} aria-hidden="true" />}
            </button>
          ))}
        </div>
        {error && <p className="qdb-cell-error qdb-cell-popover-error" role="alert">{error}</p>}
      </div>
    );
  }
  return (
    <>
      {tags && selected.length > 0 && (
        <div className="qdb-cell-selected-options">
          {selected.map((key) => {
            const option = options.find((entry) => entry.id === key);
            const title = option?.title ?? t('dbx.cell.unknownChoice');
            return (
              <span key={key} className={`qdb-cell-selected-option qdb-color-${option?.color ?? 'gray'}`}>
                <span>{title}</span>
                <button type="button" tabIndex={-1} aria-label={t('dbx.cell.removeOption', { name: title })} disabled={busy}
                  onClick={() => {
                    removeSelection(key);
                    search.current?.focus();
                  }}>
                  <X size={13} aria-hidden="true" />
                </button>
              </span>
            );
          })}
        </div>
      )}
      <div className="qdb-cell-popover-search">
        <Search size={15} />
        {currentStatus && (
          <span className={`qdb-cell-chip qdb-cell-current-status qdb-color-${currentStatus.color ?? 'gray'}`} title={currentStatus.title}>
            {currentStatus.title}
          </span>
        )}
        <input
          ref={search}
          data-initial-focus
          role="combobox"
          aria-label={t('dbx.cell.searchChoices')}
          aria-expanded="true"
          aria-autocomplete="list"
          aria-keyshortcuts={onChangeOptionColor && OPTIONS.has(property.type) ? 'Alt+Enter' : undefined}
          aria-description={onChangeOptionColor && OPTIONS.has(property.type) ? t('dbx.cell.optionColorShortcut') : undefined}
          aria-controls={`${id}-list`}
          aria-activedescendant={count ? `${id}-${at}` : undefined}
          value={query}
          readOnly={busy}
          placeholder={t('dbx.cell.searchChoices')}
          onChange={(event) => {
            setQuery(event.target.value);
            setHighlight(0);
          }}
          onKeyDown={keyboard}
        />
      </div>
      <div
        className="qdb-cell-choice-list"
        role="listbox"
        id={`${id}-list`}
        aria-label={property.name}
        aria-multiselectable={multiple || undefined}
      >
        {sections.map(({ category, options }) => {
          const label = t(`dbx.statusCategory.${category}`);
          return (
            <div
              key={category}
              className="qdb-cell-status-options"
              data-status-category={category}
              role="group"
              aria-label={label}
            >
              <div className="qdb-cell-status-heading" aria-hidden="true">{label}</div>
              {options.map(renderOption)}
            </div>
          );
        })}
        {ungrouped.map(renderOption)}
        {canCreate && (
          <button
            type="button"
            role="option"
            id={`${id}-${visible.length}`}
            aria-selected="false"
            className={`qdb-cell-option qdb-cell-create${at === visible.length ? ' active' : ''}`}
            disabled={busy}
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => setHighlight(visible.length)}
            onClick={() => void create()}
          >
            {busy ? <LoaderCircle size={15} className="qdb-cell-spinner" /> : <Plus size={15} />}
            <span>{t('dbx.cell.createOption', { name: query.trim() })}</span>
          </button>
        )}
        {editStatusProperty && (
          <button
            type="button"
            role="option"
            id={`${id}-${visible.length}`}
            aria-selected="false"
            className={`qdb-cell-option qdb-cell-edit-status${at === visible.length ? ' active' : ''}`}
            disabled={busy}
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => setHighlight(visible.length)}
            onClick={editStatusProperty}
          >
            <Settings2 size={15} aria-hidden="true" />
            {t('dbx.property.edit')}
          </button>
        )}
        {!count && <p className="qdb-cell-picker-empty">{t('dbx.cell.noChoices')}</p>}
      </div>
      {error && (
        <p className="qdb-cell-error qdb-cell-popover-error" role="alert">
          {error}
        </p>
      )}
      <footer className="qdb-cell-popover-footer">
        <span>{t(multiple ? 'dbx.cell.pickMultiple' : 'dbx.cell.pickOne')}</span>
        <button
          type="button"
          onClick={() => {
            setSelected([]);
            onChange(multiple ? [] : null);
            if (!multiple) finish(true);
          }}
          disabled={busy || !selected.length}
        >
          {t(status && property.statusDefaultOptionId ? 'dbx.cell.resetStatusToDefault' : 'dbx.cell.clear')}
        </button>
      </footer>
    </>
  );
}

function DateEditor({
  property,
  value,
  onChange,
  onValidationError,
  finish,
}: CellEditorProps & { finish: Finish }) {
  const { t } = useI18n();
  const [initialStart, initialEnd] = splitDatabaseDate(value);
  const [date, setDate] = useState(() => initialStart.slice(0, 10));
  const [endDate, setEndDate] = useState(() => initialEnd.slice(0, 10));
  const [suffix, setSuffix] = useState(() => initialStart.split('T')[1] ?? '');
  const [endSuffix, setEndSuffix] = useState(() => initialEnd.split('T')[1] ?? '');
  const [includeTime, setIncludeTime] = useState(() => initialStart.includes('T') || initialEnd.includes('T'));
  const [timeDraft, setTimeDraft] = useState(
    () =>
      initialStart.split('T')[1]?.match(/^\d{2}:\d{2}(?::\d{2})?/)?.[0] ?? '00:00:00',
  );
  const [error, setError] = useState('');
  const reportError = (message: string) => {
    setError(message);
    onValidationError?.(message);
  };
  const zone = suffix.match(/(?:Z|[+-]\d{2}:?\d{2})$/)?.[0] ?? '';
  const save = (first: string, time: string, last = endDate, endTime = endSuffix) => {
    const start = first && (time ? `${first}T${time}` : first);
    const end = last && (endTime ? `${last}T${endTime}` : last);
    if (start && end && Date.parse(end) < Date.parse(start)) {
      reportError(t('dbx.cell.invalidDateRange'));
      return;
    }
    reportError('');
    onChange(start ? (end ? `${start}/${end}` : start) : null);
  };
  const keyboard = (event: KeyboardEvent<HTMLInputElement>) => {
    if (composing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!error) finish(true, 'down');
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      if (!error) finish(false, event.shiftKey ? 'previous' : 'next');
    }
  };
  const toggleTime = (enabled: boolean) => {
    setIncludeTime(enabled);
    reportError('');
    if (!date) return;
    if (!enabled) {
      setEndSuffix('');
      save(date, '', endDate, '');
      return;
    }
    let nextSuffix = suffix;
    if (!nextSuffix) {
      const offset = -localDate(date).getTimezoneOffset();
      const offsetText = `${offset >= 0 ? '+' : '-'}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}:${String(Math.abs(offset) % 60).padStart(2, '0')}`;
      nextSuffix = `00:00:00${offsetText}`;
      setSuffix(nextSuffix);
      setTimeDraft('00:00:00');
    }
    setTimeDraft(nextSuffix.match(/^\d{2}:\d{2}(?::\d{2})?/)?.[0] ?? '00:00:00');
    const nextEndSuffix = endSuffix || nextSuffix;
    if (endDate) setEndSuffix(nextEndSuffix);
    save(date, nextSuffix, endDate, nextEndSuffix);
  };
  return (
    <div className="qdb-cell-date-editor">
      <label>
        {property.name}
        <input
          type="date"
          data-initial-focus
          aria-label={property.name}
          value={date}
          onChange={(event) => {
            const next = event.target.value;
            setDate(next);
            save(next, includeTime ? suffix : '', endDate, includeTime ? endSuffix : '');
          }}
          onKeyDown={keyboard}
        />
      </label>
      <label>
        {t('dbx.cell.endDate')}
        <input
          type="date"
          aria-label={t('dbx.cell.endDate')}
          value={endDate}
          disabled={!date}
          onKeyDown={keyboard}
          onChange={(event) => {
            const nextEnd = event.target.value;
            const nextEndSuffix = includeTime ? endSuffix || suffix : '';
            setEndDate(nextEnd);
            setEndSuffix(nextEndSuffix);
            save(date, includeTime ? suffix : '', nextEnd, nextEndSuffix);
          }}
        />
      </label>
      <label className="qdb-cell-time-toggle">
        <input
          type="checkbox"
          checked={includeTime}
          disabled={!date}
          onChange={(event) => toggleTime(event.target.checked)}
        />
        {t('dbx.cell.includeTime')}
      </label>
      {includeTime && (
        <>
          <label>
            {t('dbx.cell.time')}
            <input
              type="time"
              step="1"
              aria-label={t('dbx.cell.time')}
              value={timeDraft}
              onKeyDown={keyboard}
              onChange={(event) => {
                const next = event.target.value;
                setTimeDraft(next);
                if (!next) {
                  reportError(t('dbx.cell.invalidTime'));
                  return;
                }
                reportError('');
                const nextSuffix = `${next.length === 5 ? `${next}:00` : next}${zone}`;
                setSuffix(nextSuffix);
                if (date) save(date, nextSuffix);
              }}
            />
          </label>
          {endDate && (
            <label>
              {t('dbx.cell.endTime')}
              <input
                type="time"
                step="1"
                aria-label={t('dbx.cell.endTime')}
                value={endSuffix.match(/^\d{2}:\d{2}(?::\d{2})?/)?.[0] ?? ''}
                onKeyDown={keyboard}
                onChange={(event) => {
                  const time = event.target.value;
                  const endZone = endSuffix.match(/(?:Z|[+-]\d{2}:?\d{2})$/)?.[0] ?? zone;
                  const next = time ? `${time.length === 5 ? `${time}:00` : time}${endZone}` : '';
                  setEndSuffix(next);
                  save(date, suffix, endDate, next);
                }}
              />
            </label>
          )}
          <p className="qdb-cell-timezone">
            {t('dbx.cell.timezone', {
              zone: zone === 'Z' ? 'UTC' : zone || t('dbx.cell.localTimezone'),
            })}
          </p>
        </>
      )}
      {error && (
        <span className="qdb-cell-error" role="alert">
          {error}
        </span>
      )}
      <button
        type="button"
        disabled={!date}
        onClick={() => {
          setDate('');
          reportError('');
          onChange(null);
          finish(true);
        }}
      >
        {t('dbx.cell.clear')}
      </button>
    </div>
  );
}

function FileEditor({ property, value, onChange, onUpload }: CellEditorProps) {
  const { t } = useI18n(),
    input = useRef<HTMLInputElement>(null),
    latest = useRef(value),
    mounted = useRef(true),
    uploading = useRef(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useLayoutEffect(() => {
    latest.current = value;
  }, [value]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const upload = async (files: File[]) => {
    if (!onUpload || !files.length || uploading.current) return;
    uploading.current = true;
    setBusy(true);
    setError('');
    try {
      const urls = await onUpload(files);
      onChange([...new Set([...listValue(latest.current), ...urls])]);
    } catch (cause) {
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : t('dbx.cell.uploadFailed'));
    } finally {
      uploading.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <div
      className="qdb-cell-file-editor"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        void upload(Array.from(event.dataTransfer.files));
      }}
    >
      <div className="qdb-cell-file-list">
        {listValue(value).map((url) => (
          <div className="qdb-cell-file-item" key={url}>
            <a href={safeLink(url)} target="_blank" rel="noopener noreferrer">
              <Paperclip size={14} />
              {fileName(url)}
            </a>
            <button
              type="button"
              aria-label={t('dbx.cell.removeFile')}
              disabled={busy}
              onClick={() => onChange(listValue(latest.current).filter((item) => item !== url))}
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
      {onUpload ? (
        <button
          type="button"
          data-initial-focus
          className="qdb-cell-upload"
          disabled={busy}
          onClick={() => input.current?.click()}
        >
          {busy ? <LoaderCircle size={16} className="qdb-cell-spinner" /> : <Paperclip size={16} />}
          {t(busy ? 'dbx.cell.uploading' : 'dbx.cell.attach')}
        </button>
      ) : (
        <p className="qdb-cell-picker-empty">{t('dbx.cell.noUpload')}</p>
      )}
      <input
        ref={input}
        type="file"
        hidden
        multiple
        aria-label={`${property.name} ${t('dbx.cell.attach')}`}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          void upload(files);
        }}
      />
      {onUpload && <p className="qdb-cell-file-help">{t('dbx.cell.dropFiles')}</p>}
      {error && (
        <p className="qdb-cell-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function CheckboxActivation({
  value,
  onChange,
  finish,
}: {
  value: DbValue | undefined;
  onChange: (value: DbValue) => void;
  finish: Finish;
}) {
  const handled = useRef(false);
  useLayoutEffect(() => {
    if (!handled.current) {
      handled.current = true;
      onChange(!value);
      finish(true);
    }
  }, [value, onChange, finish]);
  return null;
}

export function CellEditor(props: CellEditorProps) {
  const {
    property,
    value,
    error,
    choices = [],
    statusDisplay,
    readOnly = false,
    onChange,
    onUpdateRelationDisplay,
    editing,
    onEditingChange,
    onNavigate,
    onValidationError,
    tabIndex,
  } = props;
  const { t } = useI18n(),
    host = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLDivElement>(null);
  const statusTrigger = useRef<HTMLButtonElement>(null);
  const pageIcon =
    props.pageIcon === undefined ? null : (
      <span className="qdb-cell-page-icon" aria-hidden="true">
        {props.pageIcon ? <PageIconMark icon={props.pageIcon} /> : <File size={18} strokeWidth={1.6} />}
      </span>
    );
  const subItemCount = props.subItemCount ? (
    <small className="qdb-cell-subitem-count" title={t('dbx.subItems.count', { count: props.subItemCount })}>
      {props.subItemCount}
    </small>
  ) : null;
  const [local, setLocal] = useState(false),
    [invalid, setInvalid] = useState<InvalidDraft>();
  const controlled = editing !== undefined,
    editable = !readOnly && !COMPUTED.has(property.type),
    active = editable && (editing ?? local);
  const controlTabIndex = tabIndex ?? (controlled ? -1 : 0);
  const changeEditing = (next: boolean) => {
    if (!controlled) setLocal(next);
    onEditingChange?.(next);
  };
  const cellFocusTarget = () => {
    const control = trigger.current ?? statusTrigger.current;
    return controlled ? host.current?.closest<HTMLElement>('[role="gridcell"]') ?? control : control;
  };
  const editStatusProperty = props.onEditStatusProperty && (() => {
    const target = cellFocusTarget();
    changeEditing(false);
    target?.focus({ preventScroll: true });
    props.onEditStatusProperty?.();
  });
  const finish: Finish = (restore = true, direction) => {
    const previousFocus = document.activeElement;
    changeEditing(false);
    if (direction && onNavigate) {
      onNavigate(direction);
      return;
    }
    if (restore)
      requestAnimationFrame(() => {
        const target = cellFocusTarget();
        const focused = document.activeElement;
        if (!focused || focused === previousFocus || focused === document.body || target?.contains(focused))
          target?.focus({ preventScroll: true });
      });
    else if (direction) {
      const focused = host.current?.querySelector<HTMLElement>('input,textarea') ??
        trigger.current ?? statusTrigger.current;
      const elements = [
        ...document.querySelectorAll<HTMLElement>(
          'button:not([disabled]),a[href],input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[contenteditable="true"],[tabindex="0"]',
        ),
      ].filter(
        (element) =>
          !element.closest('[popover]') &&
          !!element.getClientRects().length &&
          element.tabIndex >= 0,
      );
      const index = focused ? elements.indexOf(focused) : -1;
      if (index >= 0) elements[index + (direction === 'previous' ? -1 : 1)]?.focus();
    }
  };
  if (property.type === 'button') return <DatabaseButtonCell property={property} run={props.onRunButton} />;
  if (property.type === 'unique_id' && !error && (typeof value === 'number' || (typeof value === 'string' && value)))
    return <CopyableId key={value} value={String(value)} />;
  if (!editable)
    return (
      <>
        {pageIcon}
        <CellDisplay property={property} value={value} error={error} choices={choices} statusDisplay={statusDisplay}
          onOpenRelatedPage={props.showRelationLinks ? props.onOpenRelatedPage : undefined} />
        {subItemCount}
      </>
    );
  if (property.type === 'checkbox')
    return (
      <div ref={host} className="qdb-cell-editor qdb-cell-checkbox-editor">
        <button
          type="button"
          className="qdb-cell-checkbox-button"
          role="checkbox"
          aria-label={property.name}
          aria-checked={!!value}
          tabIndex={controlTabIndex}
          onKeyDown={(event) => {
            if (!composing(event) && ['Enter', ' '].includes(event.key)) {
              event.preventDefault();
              event.stopPropagation();
              onChange(!value);
              finish(true);
            }
          }}
          onClick={(event) => {
            event.stopPropagation();
            onChange(!value);
            finish(true);
          }}
        >
          <CellDisplay property={property} value={value} />
        </button>
        {active && <CheckboxActivation value={value} onChange={onChange} finish={finish} />}
      </div>
    );
  if (property.type === 'status' && statusDisplay === 'checkbox') {
    const checked = databaseStatusCheckboxState(property, value ?? null);
    const label = statusCheckboxLabel(property, value, t);
    const toggle = () => {
      const next = nextDatabaseStatusCheckboxValue(property, value ?? null);
      if (next !== undefined) {
        onChange(next);
        finish(true);
      }
    };
    return (
      <div ref={host} className="qdb-cell-editor qdb-cell-checkbox-editor">
        <button
          ref={statusTrigger}
          type="button"
          className="qdb-cell-checkbox-button qdb-cell-status-checkbox"
          role="checkbox"
          aria-checked={checked}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={active}
          aria-keyshortcuts="Space Enter F2 Alt+ArrowDown"
          title={`${label} · ${t('dbx.cell.statusCheckboxHint')}`}
          tabIndex={controlTabIndex}
          onClick={(event) => {
            event.stopPropagation();
            if (event.altKey) changeEditing(true);
            else toggle();
          }}
          onKeyDown={(event) => {
            if (composing(event)) return;
            const choose = event.key === 'Enter' || event.key === 'F2' ||
              (event.altKey && event.key === 'ArrowDown');
            if (!choose && event.key !== ' ') return;
            event.preventDefault();
            event.stopPropagation();
            if (choose) changeEditing(true);
            else if (!event.repeat) toggle();
          }}
        >
          <StatusCheckboxMark checked={checked} />
        </button>
        {active && (
          <CellPopover
            anchor={host}
            name={property.name}
            onClose={(restore) => finish(restore)}
            onNavigate={(direction) => finish(false, direction)}
          >
            <ChoiceEditor {...props} onEditStatusProperty={editStatusProperty} finish={finish} />
          </CellPopover>
        )}
      </div>
    );
  }
  return (
    <div
      ref={host}
      className={`qdb-cell-editor${active ? ' editing' : ''}${TEXT.has(property.type) ? ' qdb-cell-text-editor' : ''}`}
    >
      {active && TEXT.has(property.type) ? (
        <TextEditor
          {...props}
          finish={finish}
          initialDraft={invalid}
          onInvalid={(draft) => {
            setInvalid(draft);
            onValidationError?.(draft.error);
          }}
          onClear={() => {
            setInvalid(undefined);
            onValidationError?.('');
          }}
        />
      ) : (
        <>
          <div
            ref={trigger}
            className={`qdb-cell-trigger${!TEXT.has(property.type) ? ' qdb-cell-choice-trigger' : ''}`}
            role="button"
            tabIndex={controlTabIndex}
            aria-label={property.name}
            aria-haspopup={TEXT.has(property.type) ? undefined : 'dialog'}
            aria-expanded={TEXT.has(property.type) ? undefined : active}
            onClick={() => changeEditing(true)}
            onKeyDown={(event) => {
              if (!composing(event) && ['Enter', ' '].includes(event.key)) {
                event.preventDefault();
                event.stopPropagation();
                changeEditing(true);
              }
            }}
          >
            {pageIcon}
            <CellDisplay property={property} value={value} error={error} choices={choices} />
            {subItemCount}
            {value === null ||
            value === undefined ||
            value === '' ||
            (Array.isArray(value) && !value.length) ? (
              <span className="qdb-cell-placeholder" aria-hidden="true">
                {TEXT.has(property.type) ? '' : t('dbx.cell.empty')}
              </span>
            ) : null}
          </div>
          {invalid && (
            <span
              className="qdb-cell-error qdb-cell-unsaved-error"
              role="alert"
              title={invalid.text}
            >
              {invalid.error}
            </span>
          )}
        </>
      )}
      {active && !TEXT.has(property.type) && (
        <CellPopover
          anchor={host}
          name={property.name}
          onClose={(restore) => finish(restore)}
          onNavigate={(direction) => finish(false, direction)}
        >
          {property.type === 'date' ? (
            <DateEditor {...props} finish={finish} />
          ) : property.type === 'file' ? (
            <FileEditor {...props} />
          ) : property.type === 'place' ? (
            <DatabasePlaceInput value={value} autoFocus onChange={(next) => { onChange(next); finish(true); }} />
          ) : property.type === 'relation' ? (
            <RelationPicker
              relation={property.relation}
              value={listValue(value)}
              choices={props.choices}
              onChange={onChange}
              onClose={finish}
              onOpen={props.onOpenRelatedPage && ((id) => props.onOpenRelatedPage?.(property, id))}
              onUpdateDisplay={onUpdateRelationDisplay && ((databaseId, configuration) =>
                onUpdateRelationDisplay(property.id, databaseId, configuration))}
              onCreatePage={props.onCreateRelationPage}
              renderPageLabel={(choice, title) => <RelationDisplayLabel choice={choice}><span>{title}</span></RelationDisplayLabel>}
            />
          ) : (
            <ChoiceEditor {...props} onEditStatusProperty={editStatusProperty} finish={finish} />
          )}
        </CellPopover>
      )}
    </div>
  );
}
