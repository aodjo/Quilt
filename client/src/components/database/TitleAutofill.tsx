import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, LoaderCircle, Sparkles, X } from 'lucide-react';
import type { DbProperty } from '../../../../worker/src/lib/database-types';
import { getWorkspaceId } from '../../lib/api';
import { useI18n } from '../../i18n';
import './title-autofill.css';

interface AutofillRow {
  id: string;
  context: string;
}
interface Model {
  id: string;
  name: string;
  provider: string;
  providerName: string;
}
interface Outcome extends AutofillRow {
  status:
    | 'generating'
    | 'preview'
    | 'previewError'
    | 'saving'
    | 'done'
    | 'skipped'
    | 'error'
    | 'stopped';
  title?: string;
  generatedWith?: string;
  error?: string;
}
interface Props {
  /** Only authorized rows whose title is currently empty. */
  rows: AutofillRow[];
  property: DbProperty;
  /** Must recheck that the row is still editable and empty; false means skipped. */
  onFill: (rowId: string, title: string) => Promise<unknown>;
  onClose: () => void;
}
const BATCH_SIZE = 20;
const CONTEXT_LIMIT = 4000;
const GENERATION_TIMEOUT = 60_000;
const RESPONSE_LIMIT = 16_384;

function availableModels(value: unknown): Model[] {
  if (
    !value ||
    typeof value !== 'object' ||
    !('providers' in value) ||
    !Array.isArray(value.providers)
  )
    return [];
  return value.providers
    .flatMap((group: unknown) => {
      if (
        !group ||
        typeof group !== 'object' ||
        !('provider' in group) ||
        typeof group.provider !== 'string' ||
        !('models' in group) ||
        !Array.isArray(group.models)
      )
        return [];
      const provider = group.provider,
        name = 'name' in group && typeof group.name === 'string' ? group.name : provider;
      return group.models.flatMap((model: unknown) =>
        model &&
        typeof model === 'object' &&
        'id' in model &&
        typeof model.id === 'string' &&
        model.id
          ? [
              {
                id: model.id,
                name: 'name' in model && typeof model.name === 'string' ? model.name : model.id,
                provider,
                providerName: name,
              },
            ]
          : [],
      );
    })
    .slice(0, 100);
}

/** A response is usable only after the server's done event, never after a partial stream. */
async function readTitleStream(
  response: Response,
  signal: AbortSignal,
  invalidMessage: string,
  streamMessage: string,
): Promise<string> {
  if (!response.headers.get('Content-Type')?.includes('text/event-stream') || !response.body)
    throw new Error(streamMessage);
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let buffer = '',
    text = '',
    complete = false;
  const frame = (source: string) => {
    const data = source
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data) return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      throw new Error(streamMessage);
    }
    if (!event || typeof event !== 'object' || !('type' in event)) throw new Error(streamMessage);
    if (event.type === 'token') {
      if (!('text' in event) || typeof event.text !== 'string') throw new Error(streamMessage);
      text += event.text;
      if (text.length > RESPONSE_LIMIT) throw new Error(invalidMessage);
    }
    if (event.type === 'error')
      throw new Error(
        'message' in event && typeof event.message === 'string'
          ? event.message.slice(0, 300)
          : streamMessage,
      );
    if (event.type === 'done') complete = true;
  };
  try {
    while (!complete) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      if (buffer.length > 65_536) throw new Error(streamMessage);
      let separator: RegExpExecArray | null;
      while ((separator = /\r?\n\r?\n/.exec(buffer))) {
        frame(buffer.slice(0, separator.index));
        buffer = buffer.slice(separator.index + separator[0].length);
        if (complete) break;
      }
      if (chunk.done) {
        if (!complete && buffer.trim()) frame(buffer);
        break;
      }
    }
    signal.throwIfAborted();
    if (!complete) throw new Error(streamMessage);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  let candidate = text
    .trim()
    .replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, '$1')
    .trim();
  if (candidate.startsWith('{') || candidate.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      candidate =
        typeof parsed === 'string'
          ? parsed
          : parsed &&
              typeof parsed === 'object' &&
              'title' in parsed &&
              typeof parsed.title === 'string'
            ? parsed.title
            : '';
    } catch {
      throw new Error(invalidMessage);
    }
  } else if (candidate.includes('\n')) throw new Error(invalidMessage);
  candidate = candidate
    .replace(/^#{1,6}\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    !candidate ||
    candidate.length > 1000 ||
    Array.from(candidate).some((character) => character.charCodeAt(0) < 32)
  )
    throw new Error(invalidMessage);
  return candidate;
}

export function TitleAutofill({ rows, property, onFill, onClose }: Props) {
  const { t, locale } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null),
    prompt = useRef<HTMLTextAreaElement>(null),
    origin = useRef(document.activeElement as HTMLElement | null);
  const mounted = useRef(false),
    composing = useRef(false),
    locked = useRef(false),
    stopRequested = useRef(false),
    controller = useRef<AbortController | null>(null);
  const currentRows = useRef(rows),
    fill = useRef(onFill),
    outcomes = useRef<Outcome[]>([]);
  const [models, setModels] = useState<Model[]>([]),
    [modelId, setModelId] = useState(''),
    [loading, setLoading] = useState(true),
    [loadError, setLoadError] = useState(''),
    [reload, setReload] = useState(0);
  const [instruction, setInstruction] = useState(''),
    [records, setRecords] = useState<Outcome[]>([]),
    [busy, setBusy] = useState(false),
    [stopping, setStopping] = useState(false),
    [progress, setProgress] = useState({ done: 0, total: 0 });
  useLayoutEffect(() => {
    currentRows.current = rows;
    fill.current = onFill;
  }, [rows, onFill]);
  useEffect(() => {
    mounted.current = true;
    const element = dialog.current!,
      previous = origin.current;
    const popover = previous?.closest('[popover]');
    const invoker = popover
      ? [...document.querySelectorAll<HTMLButtonElement>('button[popovertarget]')].find(
          (button) => button.popoverTargetElement === popover,
        )
      : undefined;
    element.showModal();
    prompt.current?.focus({ preventScroll: true });
    return () => {
      mounted.current = false;
      stopRequested.current = true;
      controller.current?.abort();
      element.close();
      const target = previous?.isConnected && previous.getClientRects().length ? previous : invoker;
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const request = new AbortController();
    void (async () => {
      setLoading(true);
      setLoadError('');
      try {
        const workspace = getWorkspaceId();
        const response = await fetch('/api/ai/models', {
          credentials: 'include',
          headers: {
            'x-app-locale': locale,
            ...(workspace ? { 'X-Workspace-Id': workspace } : {}),
          },
          signal: request.signal,
        });
        if (!response.ok) throw new Error(t('dbx.autofill.modelsFailed'));
        const next = availableModels(await response.json());
        if (!request.signal.aborted) {
          setModels(next);
          setModelId((previous) =>
            next.some((model) => model.id === previous) ? previous : (next[0]?.id ?? ''),
          );
        }
      } catch {
        if (!request.signal.aborted) {
          setModels([]);
          setLoadError(t('dbx.autofill.modelsFailed'));
        }
      } finally {
        if (!request.signal.aborted) setLoading(false);
      }
    })();
    return () => request.abort();
  }, [reload, locale, t]);

  const states = new Map(records.map((record) => [record.id, record.status]));
  const statusFor = (id: string) => states.get(id);
  const identities = new Set<string>();
  const unique = rows.filter((row) => {
    if (!row.id || identities.has(row.id)) return false;
    identities.add(row.id);
    return true;
  });
  const pending = unique.filter(
    (row) => !['done', 'skipped', 'error'].includes(statusFor(row.id) ?? ''),
  );
  const failed = unique.filter((row) => statusFor(row.id) === 'error');
  const model = models.find((model) => model.id === modelId);
  const update = (record: Outcome) => {
    if (!mounted.current) return;
    const next = [...outcomes.current],
      index = next.findIndex((entry) => entry.id === record.id);
    if (index < 0) next.push(record);
    else next[index] = record;
    outcomes.current = next;
    setRecords(next);
  };
  const stop = () => {
    stopRequested.current = true;
    controller.current?.abort();
    if (mounted.current && locked.current) setStopping(true);
  };
  const close = () => {
    stop();
    onClose();
  };
  const run = async (retry: boolean, previewOnly = false) => {
    if (locked.current || !model || !instruction.trim() || property.type !== 'title') return;
    const workspace = getWorkspaceId(),
      selectedModel = model,
      task = instruction.trim();
    const seen = new Set<string>();
    const batch = currentRows.current
      .filter((row) => {
        if (!row.id || seen.has(row.id)) return false;
        seen.add(row.id);
        const state = outcomes.current.find((entry) => entry.id === row.id)?.status;
        return retry ? state === 'error' : !['done', 'skipped', 'error'].includes(state ?? '');
      })
      .slice(0, previewOnly ? 1 : BATCH_SIZE)
      .map((row) => ({ id: row.id, context: String(row.context ?? '').slice(0, CONTEXT_LIMIT) }));
    if (!batch.length) return;
    locked.current = true;
    stopRequested.current = false;
    setBusy(true);
    setStopping(false);
    setProgress({ done: 0, total: batch.length });
    try {
      for (const [index, row] of batch.entries()) {
        if (!mounted.current || stopRequested.current || getWorkspaceId() !== workspace) break;
        if (!currentRows.current.some((entry) => entry.id === row.id)) {
          update({ ...row, status: 'skipped' });
          setProgress({ done: index + 1, total: batch.length });
          continue;
        }
        const previous = outcomes.current.find((entry) => entry.id === row.id);
        const generatedWith = JSON.stringify([
          task,
          selectedModel.provider,
          selectedModel.id,
          property.name,
          row.context,
        ]);
        let title =
            !previewOnly && previous?.generatedWith === generatedWith ? previous.title : undefined,
          timedOut = false;
        const request = new AbortController();
        controller.current = request;
        const timer = window.setTimeout(() => {
          timedOut = true;
          request.abort();
        }, GENERATION_TIMEOUT);
        try {
          if (!title) {
            update({ ...row, status: 'generating' });
            const response = await fetch('/api/ai/chat', {
              method: 'POST',
              credentials: 'include',
              signal: request.signal,
              headers: {
                'Content-Type': 'application/json',
                'x-app-locale': locale,
                ...(workspace ? { 'X-Workspace-Id': workspace } : {}),
              },
              body: JSON.stringify({
                provider: selectedModel.provider,
                model: selectedModel.id,
                promptType: 'inline-write',
                thinking: false,
                messages: [
                  {
                    role: 'user',
                    content: t('dbx.autofill.prompt', {
                      instruction: task,
                      property: property.name,
                      context: JSON.stringify(row.context),
                    }),
                  },
                ],
              }),
            });
            if (!response.ok) {
              const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
              throw new Error(
                typeof body?.error === 'string'
                  ? body.error.slice(0, 300)
                  : t('dbx.autofill.requestFailed', { status: response.status }),
              );
            }
            title = await readTitleStream(
              response,
              request.signal,
              t('dbx.autofill.invalidTitle'),
              t('dbx.autofill.streamFailed'),
            );
          }
          window.clearTimeout(timer);
          if (!mounted.current || stopRequested.current || getWorkspaceId() !== workspace) {
            if (mounted.current) update({ ...row, title, generatedWith, status: 'stopped' });
            break;
          }
          if (!currentRows.current.some((entry) => entry.id === row.id))
            update({ ...row, title, generatedWith, status: 'skipped' });
          else if (previewOnly) update({ ...row, title, generatedWith, status: 'preview' });
          else {
            update({ ...row, title, generatedWith, status: 'saving' });
            const saved = await fill.current(row.id, title);
            if (mounted.current)
              update({
                ...row,
                title,
                generatedWith,
                status: saved === false ? 'skipped' : 'done',
              });
          }
        } catch (cause) {
          if (!mounted.current) break;
          if (stopRequested.current || getWorkspaceId() !== workspace) {
            update({ ...row, title, generatedWith, status: 'stopped' });
            break;
          }
          update({
            ...row,
            title,
            generatedWith,
            status: previewOnly ? 'previewError' : 'error',
            error: timedOut
              ? t('dbx.autofill.timeout')
              : cause instanceof Error
                ? cause.message
                : t('dbx.autofill.requestFailed', { status: '—' }),
          });
        } finally {
          window.clearTimeout(timer);
          if (controller.current === request) controller.current = null;
        }
        if (mounted.current) setProgress({ done: index + 1, total: batch.length });
      }
    } finally {
      locked.current = false;
      if (mounted.current) {
        setBusy(false);
        setStopping(false);
      }
    }
  };
  const success = records.filter((record) => record.status === 'done').length,
    errors = records.filter((record) => record.status === 'error').length;
  const unavailable =
    loading || !!loadError || !models.length || !instruction.trim() || property.type !== 'title';
  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-title-autofill"
      aria-labelledby="qdb-title-autofill-heading"
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        if (!composing.current) close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <header>
        <div>
          <Sparkles size={17} />
          <h2 id="qdb-title-autofill-heading">{t('dbx.autofill.title')}</h2>
        </div>
        <button
          type="button"
          className="qdb-title-autofill-close"
          aria-label={t('dbx.close')}
          onClick={close}
        >
          <X size={17} />
        </button>
      </header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!composing.current) void run(false);
        }}
      >
        <section className="qdb-title-autofill-fields">
          <p className="qdb-title-autofill-description">
            {t('dbx.autofill.description', { name: property.name })}
          </p>
          <label>
            {t('dbx.autofill.instruction')}
            <textarea
              ref={prompt}
              rows={3}
              maxLength={2000}
              value={instruction}
              placeholder={t('dbx.autofill.placeholder')}
              disabled={busy}
              onChange={(event) => setInstruction(event.target.value)}
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={() => {
                composing.current = false;
              }}
            />
          </label>
          <label>
            {t('dbx.autofill.model')}
            <select
              value={modelId}
              disabled={busy || loading || !models.length}
              onChange={(event) => setModelId(event.target.value)}
            >
              {!models.length && (
                <option value="">
                  {t(loading ? 'common.loading' : 'dbx.autofill.noModelsLabel')}
                </option>
              )}
              {[...new Set(models.map((entry) => entry.provider))].map((provider) => (
                <optgroup
                  key={provider}
                  label={models.find((entry) => entry.provider === provider)!.providerName}
                >
                  {models
                    .filter((entry) => entry.provider === provider)
                    .map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.name}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          </label>
          {loading ? (
            <p role="status">{t('common.loading')}</p>
          ) : loadError ? (
            <p className="qdb-title-autofill-error" role="alert">
              {loadError}{' '}
              <button type="button" onClick={() => setReload((value) => value + 1)}>
                {t('dbx.retry')}
              </button>
            </p>
          ) : (
            !models.length && (
              <p className="qdb-title-autofill-notice" role="status">
                {t('dbx.autofill.noModels')}{' '}
                <button type="button" onClick={() => setReload((value) => value + 1)}>
                  {t('dbx.retry')}
                </button>
              </p>
            )
          )}
          {property.type !== 'title' && (
            <p className="qdb-title-autofill-error" role="alert">
              {t('dbx.autofill.titleOnly')}
            </p>
          )}
          {!unique.length && !records.length && <p role="status">{t('dbx.autofill.noRows')}</p>}
          <p className="qdb-title-autofill-notice">
            {t('dbx.autofill.scope', { count: unique.length, limit: BATCH_SIZE })}
          </p>
          {(busy || records.length > 0) && (
            <div className="qdb-title-autofill-progress" role="status" aria-live="polite">
              {busy ? (
                <>
                  <LoaderCircle size={14} className="qdb-title-autofill-spinner" />
                  {t(stopping ? 'dbx.autofill.stopping' : 'dbx.autofill.progress', {
                    done: progress.done,
                    total: progress.total,
                  })}
                </>
              ) : (
                t('dbx.autofill.summary', { success, errors })
              )}
            </div>
          )}
        </section>
        {records.length > 0 && (
          <ol className="qdb-title-autofill-results" aria-label={t('dbx.autofill.results')}>
            {records.map((record, index) => (
              <li key={record.id} data-status={record.status}>
                <div>
                  <span className="qdb-title-autofill-row">
                    {record.context.trim().slice(0, 100) ||
                      t('dbx.autofill.row', { number: index + 1 })}
                  </span>
                  <span className="qdb-title-autofill-row-status">
                    {record.status === 'done' && <Check size={13} />}
                    {t(`dbx.autofill.status.${record.status}`)}
                  </span>
                </div>
                {record.title && <strong>{record.title}</strong>}
                {record.error && (
                  <p className="qdb-title-autofill-error" role="alert">
                    {record.error}
                  </p>
                )}
              </li>
            ))}
          </ol>
        )}
        <footer>
          {busy ? (
            <button type="button" disabled={stopping} onClick={stop}>
              {t('dbx.autofill.stop')}
            </button>
          ) : (
            <button type="button" onClick={close}>
              {t('dbx.close')}
            </button>
          )}
          {!busy && failed.length > 0 && (
            <button type="button" disabled={unavailable} onClick={() => void run(true)}>
              {t('dbx.autofill.retryFailed', { count: Math.min(BATCH_SIZE, failed.length) })}
            </button>
          )}
          {!busy && (
            <button
              type="button"
              disabled={unavailable || !pending.length}
              onClick={() => void run(false, true)}
            >
              {t('dbx.autofill.preview')}
            </button>
          )}
          <button
            type="submit"
            className="qdb-title-autofill-primary"
            disabled={busy || unavailable || !pending.length}
          >
            {t('dbx.autofill.fill', { count: Math.min(BATCH_SIZE, pending.length) })}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
