import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, MoreHorizontal } from 'lucide-react';
import { pageCommentsChanged } from '../hooks/usePageComments';
import { useI18n } from '../i18n';
import {
  fetchCommentNotificationMode, setCommentNotificationMode, type CommentNotificationMode,
} from '../lib/api';
import { useWorkspaces } from '../workspaces';
import './inbox-page-section.css';

function PageNotificationSettings({ pageId, title }: { pageId: string; title: string }) {
  const { t } = useI18n();
  const { active } = useWorkspaces();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<CommentNotificationMode>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const settings = useRef<HTMLDetailsElement>(null);
  const workspaceId = active.id;

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && settings.current && !settings.current.contains(event.target))
        settings.current.open = false;
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !settings.current) return;
      settings.current.open = false;
      settings.current.querySelector('summary')?.focus();
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  useEffect(() => {
    if (!open || saving) return;
    const controller = new AbortController();
    void fetchCommentNotificationMode(pageId, { workspaceId, signal: controller.signal }).then(
      ({ notificationMode }) => {
        if (!controller.signal.aborted) setMode(notificationMode);
      },
      () => {
        if (!controller.signal.aborted) setLoadFailed(true);
      },
    );
    return () => controller.abort();
  }, [pageId, workspaceId, open, saving, attempt]);

  const updateMode = async (value: CommentNotificationMode) => {
    setSaving(true);
    setSaveFailed(false);
    try {
      await setCommentNotificationMode(pageId, value, { workspaceId });
      setMode(value);
      pageCommentsChanged(pageId);
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const label = t('inbox.pageNotifications', { title });
  return (
    <details ref={settings} className="inbox-page-options" onToggle={(event) => {
      const expanded = event.currentTarget.open;
      if (expanded) {
        setMode(undefined);
        setLoadFailed(false);
        setSaveFailed(false);
      }
      setOpen(expanded);
    }}>
      <summary aria-label={label} title={label} data-inbox-page-notifications="">
        <MoreHorizontal size={16} aria-hidden="true" />
      </summary>
      <div className="inbox-page-options-panel">
        {mode ? (
          <label>
            {t('comments.notificationMode')}
            <select
              value={mode}
              disabled={saving || loadFailed}
              onChange={(event) => void updateMode(event.currentTarget.value === 'all' ? 'all' : 'replies')}
            >
              <option value="replies">{t('comments.notifications.replies')}</option>
              <option value="all">{t('comments.notifications.all')}</option>
            </select>
          </label>
        ) : !loadFailed && <span role="status">{t('common.loading')}</span>}
        {loadFailed && <p role="alert">
          {t('inbox.loadFailed')}{' '}
          <button type="button" onClick={() => { setLoadFailed(false); setAttempt((count) => count + 1); }}>
            {t('inbox.retry')}
          </button>
        </p>}
        {saveFailed && <p role="alert">{t('inbox.updateFailed')}</p>}
      </div>
    </details>
  );
}

export function InboxPageSection({ pageId, title, children, showCommentSettings = true }: {
  pageId: string;
  title: string;
  children: ReactNode;
  showCommentSettings?: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const threadsId = useId();
  const name = title || t('common.untitled');
  return (
    <section className="inbox-group" data-inbox-page-group={pageId}>
      <div className="inbox-group-heading">
        <h2>
          <button
            type="button"
            data-inbox-page-collapse=""
            aria-expanded={expanded}
            aria-controls={threadsId}
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronRight size={14} aria-hidden="true" />
            <span>{name}</span>
          </button>
        </h2>
        {showCommentSettings && <PageNotificationSettings pageId={pageId} title={name} />}
      </div>
      <div id={threadsId} hidden={!expanded}>{children}</div>
    </section>
  );
}
