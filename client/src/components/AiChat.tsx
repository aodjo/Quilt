import { PageIconMark, readPageGlyph } from './PageIconMark';
import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { BsReverseLayoutSidebarInsetReverse } from 'react-icons/bs';
import { useAppContext } from '../App';
import { searchUsers } from '../lib/api';
import * as api from '../lib/api';
import { marked, type RendererObject } from 'marked';
import { useI18n } from '../i18n';

type ContentSegment =
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; label: string };

interface Message {
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  toolCalls?: { name: string; label: string }[];
  segments?: ContentSegment[];
}

interface ChatSession {
  id: string;
  title: string;
  messages: Message[];
  model: string;
  createdAt: number;
  updatedAt: number;
}

interface ProviderInfo {
  provider: string;
  name: string;
  models: { id: string; name: string; supportsThinking?: boolean }[];
}

interface MentionItem {
  type: 'page' | 'user';
  id: string;
  name: string;
  icon: string;
  secondary?: string;
}

interface Props {
  mode: 'popup' | 'sidebar';
  onToggleMode: () => void;
  onClose: () => void;
  pageContext?: { id: string; title: string; content: string } | null;
  onPageModified?: () => void;
}

// ── Markdown rendering ──

/**
 * marked passes raw HTML through untouched, and model output is attacker
 * influenced (page content is injected into the prompt), so the rendered HTML
 * has to be made safe here — no sanitizer library is available. The renderer
 * overrides below close the two ways markup can reach the DOM: raw HTML tokens
 * are printed as literal text, and link/image URLs are limited to a scheme
 * allowlist. Everything else keeps marked's default output.
 */

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Schemes allowed in a rendered href/src; site-relative URLs are also allowed. */
const SAFE_URL_SCHEMES = ['http:', 'https:', 'mailto:'];

/** Character references a scheme can be smuggled behind (lowercased names). */
const URL_ENTITIES: Record<string, string> = {
  amp: '&',
  colon: ':',
  tab: '\t',
  newline: '\n',
  sol: '/',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/**
 * Escapes markup characters in text that must never be parsed as HTML.
 * Existing character references are left intact, which is what marked's own
 * escaper does, so legitimate markdown renders exactly as before.
 */
function escapeHtml(value: string): string {
  return value.replace(
    /[<>"']|&(?!(?:#\d{1,7}|#[Xx][\da-fA-F]{1,6}|\w+);)/g,
    (ch) => HTML_ESCAPES[ch],
  );
}

/**
 * Escapes a URL for a double-quoted attribute. Unlike escapeHtml this always
 * encodes '&', so a character reference such as '&#106;avascript:' can never be
 * decoded back into a scheme by the browser.
 */
function escapeUrlAttr(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

/** Decodes the numeric and named character references browsers resolve in attributes. */
function decodeEntities(value: string): string {
  return value.replace(
    /&(#\d{1,7}|#[Xx][\da-fA-F]{1,6}|[a-zA-Z][\dA-Za-z]*);?/g,
    (match, body: string) => {
      if (body.charAt(0) === '#') {
        const hex = body.charAt(1) === 'x' || body.charAt(1) === 'X';
        const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
        return String.fromCodePoint(code);
      }
      const named = URL_ENTITIES[body.toLowerCase()];
      return named === undefined ? match : named;
    },
  );
}

/** Drops the whitespace and control characters browsers ignore inside a URL. */
function stripBlankChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) as number;
    if (code > 0x20 && code !== 0x7f) out += ch;
  }
  return out;
}

/**
 * Returns the URL to render, or null when it must be dropped.
 * The scheme is inspected after decoding character references and stripping the
 * control characters browsers ignore, so 'java&#9;script:' and '&#106;avascript:'
 * style evasions are rejected along with plain javascript:, data: and vbscript:.
 */
function sanitizeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const probe = stripBlankChars(decodeEntities(url)).toLowerCase();
  const colon = probe.indexOf(':');
  if (colon !== -1) {
    // A ':' after the first '/', '?' or '#' belongs to the path, not to a scheme.
    const boundary = probe.search(/[/?#]/);
    if (
      (boundary === -1 || colon < boundary) &&
      !SAFE_URL_SCHEMES.includes(probe.slice(0, colon + 1))
    ) {
      return null;
    }
  }
  try {
    // Same cleaning marked applies, so ordinary links look unchanged.
    return encodeURI(url).replace(/%25/g, '%');
  } catch {
    return null;
  }
}

const safeRenderer: RendererObject = {
  /** Raw HTML — block tokens and inline tags alike — is rendered as literal text. */
  html({ text }) {
    return escapeHtml(text);
  },
  /**
   * Text collected inside a raw block (<script>/<style>/<pre>) is flagged as
   * pre-escaped by marked and would otherwise be emitted verbatim; force it
   * through the escaper. Every other text token keeps the default handling.
   */
  text(token) {
    if ('escaped' in token && token.escaped) return escapeHtml(token.text);
    return false;
  },
  link({ href, title, tokens }) {
    const label = this.parser.parseInline(tokens);
    const safeHref = sanitizeUrl(href);
    if (safeHref === null) return label;
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    return `<a href="${escapeUrlAttr(safeHref)}"${titleAttr}>${label}</a>`;
  },
  image({ href, title, text, tokens }) {
    const alt = tokens ? this.parser.parseInline(tokens, this.parser.textRenderer) : text;
    const safeSrc = sanitizeUrl(href);
    if (safeSrc === null) return escapeHtml(alt);
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    return `<img src="${escapeUrlAttr(safeSrc)}" alt="${escapeHtml(alt)}"${titleAttr}>`;
  },
};

marked.setOptions({ breaks: true, gfm: true });
marked.use({ renderer: safeRenderer });

function renderMarkdown(text: string): string {
  return marked.parse(text, { async: false }) as string;
}

// ── Session persistence ──

const SESSIONS_KEY = 'ai-chat-sessions';
const MODEL_KEY = 'ai-selected-model';
const THINKING_KEY = 'ai-thinking-enabled';
const MAX_SESSIONS = 30;

function generateId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function loadSessions(): ChatSession[] {
  try {
    return JSON.parse(localStorage.getItem(SESSIONS_KEY) || '[]');
  } catch {
    return [];
  }
}

function persistSessions(sessions: ChatSession[]) {
  localStorage.setItem(SESSIONS_KEY, JSON.stringify(sessions.slice(0, MAX_SESSIONS)));
}

function extractThinkingTitle(text: string): string | null {
  const match = text.match(/^\*\*(.+?)\*\*/);
  return match ? match[1] : null;
}

function ThinkingBlock({ text, isStreaming }: { text: string; isStreaming: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [displayTitle, setDisplayTitle] = useState<string | null>(null);
  const [animating, setAnimating] = useState(false);
  const prevTitleRef = useRef<string | null>(null);

  const currentTitle = extractThinkingTitle(text);

  useEffect(() => {
    if (currentTitle && currentTitle !== prevTitleRef.current) {
      if (prevTitleRef.current !== null) {
        setAnimating(true);
        setTimeout(() => {
          setDisplayTitle(currentTitle);
          setAnimating(false);
        }, 150);
      } else {
        setDisplayTitle(currentTitle);
      }
      prevTitleRef.current = currentTitle;
    }
  }, [currentTitle]);

  const label = isStreaming
    ? displayTitle || t('aiChat.thinkingInProgress')
    : t('aiChat.thinkingDone');

  return (
    <div className="ai-thinking">
      <button className="ai-thinking-toggle" onClick={() => setOpen(!open)}>
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="currentColor"
          style={{ color: 'var(--text-secondary)' }}
        >
          <path d="M8 1.385c-2.23 0-4.035 1.793-4.035 3.985 0 .782.193 1.525.56 2.147.09.161.181.312.281.473.454.725.86 1.386.86 2.08a.63.63 0 0 0 .624.625.63.63 0 0 0 .625-.625c.01-1.064-.553-1.972-1.041-2.75l-.27-.448a3 3 0 0 1-.389-1.512C5.215 3.853 6.46 2.625 8 2.625s2.785 1.228 2.785 2.735c0 .558-.137 1.084-.39 1.512l-.269.449-.01.016c-.475.773-1.03 1.675-1.03 2.723a.63.63 0 0 0 .55.62v.015h.074a.63.63 0 0 0 .625-.625c0-.684.406-1.355.859-2.08v-.002l.001-.001q.067-.117.139-.233t.141-.237c.367-.622.56-1.365.56-2.147 0-2.202-1.815-3.985-4.035-3.985m-1.6 10.19a.63.63 0 0 0-.625.625.63.63 0 0 0 .625.625h3.2a.63.63 0 0 0 .625-.625.63.63 0 0 0-.625-.625zm.8 1.8a.63.63 0 0 0-.625.625.63.63 0 0 0 .625.625h1.6A.63.63 0 0 0 9.425 14a.63.63 0 0 0-.625-.625z" />
        </svg>
        <span className={`ai-thinking-label${animating ? ' slide-up' : ''}`}>{label}</span>
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="currentColor"
          className={`ai-thinking-chevron${open ? ' open' : ''}`}
          style={{ color: 'var(--text-muted)' }}
        >
          <path d="M6.722 3.238a.625.625 0 1 0-.884.884L9.716 8l-3.878 3.878a.625.625 0 0 0 .884.884l4.32-4.32a.625.625 0 0 0 0-.884z" />
        </svg>
      </button>
      {open && (
        <div className="ai-thinking-content">
          {text.split(/(\*\*[^*]+\*\*)/).map((part, i) => {
            if (part.startsWith('**') && part.endsWith('**')) {
              return <strong key={i}>{part.slice(2, -2)}</strong>;
            }
            return part;
          })}
        </div>
      )}
    </div>
  );
}

// ── Helpers for contentEditable input ──

/** Extract plain text + mention IDs from contentEditable div */
function parseInputDOM(el: HTMLElement): { text: string; mentionedPageIds: string[] } {
  let text = '';
  const pageIds: string[] = [];

  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent || '';
    } else if (node instanceof HTMLElement) {
      if (node.classList.contains('ai-mention-pill')) {
        const mType = node.getAttribute('data-mention-type');
        const mId = node.getAttribute('data-mention-id') || '';
        const mName = node.getAttribute('data-mention-name') || '';
        text += `@${mName}`;
        if (mType === 'page' && mId) pageIds.push(mId);
      } else if (node.tagName === 'BR') {
        text += '\n';
      } else {
        text += node.textContent || '';
      }
    }
  }
  return { text, mentionedPageIds: pageIds };
}

/** Get text content before cursor, walking only text nodes (not pill internals) */
function getTextBeforeCursor(el: HTMLElement): string {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return '';
  const range = sel.getRangeAt(0);

  let text = '';
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node === range.startContainer) {
        text += (node.textContent || '').slice(0, range.startOffset);
        break;
      }
      text += node.textContent || '';
    } else if (node instanceof HTMLElement) {
      if (node.contains(range.startContainer)) {
        break;
      }
      if (node.classList.contains('ai-mention-pill')) {
        text += `@${node.getAttribute('data-mention-name') || ''}`;
      } else if (node.tagName === 'BR') {
        text += '\n';
      } else {
        text += node.textContent || '';
      }
    }
  }
  return text;
}

const PAGE_ICON_SVG =
  '<svg width="14" height="14" viewBox="4.12 2.37 11.75 15.25" fill="currentColor"><path d="M13.3 14.25a.55.55 0 0 1-.55.55h-5.5a.55.55 0 1 1 0-1.1h5.5a.55.55 0 0 1 .55.55m-.55-1.95a.55.55 0 1 0 0-1.1h-5.5a.55.55 0 0 0 0 1.1z"/><path d="M6.25 2.375A2.125 2.125 0 0 0 4.125 4.5v11c0 1.174.951 2.125 2.125 2.125h7.5a2.125 2.125 0 0 0 2.125-2.125V8.121c0-.563-.224-1.104-.622-1.502L11.63 2.997a2.13 2.13 0 0 0-1.502-.622zM5.375 4.5c0-.483.392-.875.875-.875h3.7V6.25A2.05 2.05 0 0 0 12 8.3h2.625v7.2a.875.875 0 0 1-.875.875h-7.5a.875.875 0 0 1-.875-.875zm8.691 2.7H12a.95.95 0 0 1-.95-.95V4.184z"/></svg>';

function MentionIcon({ item }: { item: MentionItem }) {
  if (item.type === 'page') {
    if (item.icon) {
      return <span className="ai-mention-item-icon ai-mention-icon-emoji"><PageIconMark icon={item.icon} /></span>;
    }
    return (
      <span
        className="ai-mention-item-icon ai-mention-icon-svg"
        dangerouslySetInnerHTML={{ __html: PAGE_ICON_SVG }}
      />
    );
  }
  const letter = (item.name || item.secondary || '?').charAt(0).toUpperCase();
  return <span className="ai-mention-item-icon ai-mention-icon-avatar">{letter}</span>;
}

function formatDate(
  ts: number,
  locale: 'ko' | 'en',
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const d = new Date(ts);
  const now = new Date();
  const diff = now.getTime() - ts;
  if (diff < 60000) return t('aiChat.justNow');
  if (diff < 3600000) return t('aiChat.minutesAgo', { count: Math.floor(diff / 60000) });
  if (diff < 86400000) return t('aiChat.hoursAgo', { count: Math.floor(diff / 3600000) });
  return d.toLocaleDateString(
    locale === 'ko' ? 'ko-KR' : 'en-US',
    d.getFullYear() === now.getFullYear()
      ? { month: 'numeric', day: 'numeric' }
      : { year: 'numeric', month: 'numeric', day: 'numeric' },
  );
}

export function AiChat({ mode, onToggleMode, onClose, pageContext, onPageModified }: Props) {
  const { locale, t } = useI18n();
  const { pages } = useAppContext();
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(false);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [selectedModel, setSelectedModel] = useState('');
  const [toolStatus, setToolStatus] = useState<string | null>(null);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [includeContext, setIncludeContext] = useState(true);
  const [thinkingEnabled, setThinkingEnabled] = useState(() => {
    try {
      return localStorage.getItem(THINKING_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [users, setUsers] = useState<MentionItem[]>([]);

  // Session state
  const [sessions, setSessions] = useState<ChatSession[]>(loadSessions);
  const [currentSessionId, setCurrentSessionId] = useState(generateId);
  const [showHistory, setShowHistory] = useState(false);

  const inputRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const mentionMenuRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const loadingRef = useRef(false);
  const messagesRef = useRef(messages);
  const pageContextRef = useRef(pageContext);
  const includeContextRef = useRef(includeContext);
  const onPageModifiedRef = useRef(onPageModified);
  const userFetchTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Keep refs in sync
  messagesRef.current = messages;
  pageContextRef.current = pageContext;
  includeContextRef.current = includeContext;
  onPageModifiedRef.current = onPageModified;

  // Flatten all models with provider info
  const allModels = providers.flatMap((p) =>
    p.models.map((m) => ({ ...m, provider: p.provider, providerName: p.name })),
  );
  const currentModel = allModels.find((m) => m.id === selectedModel);
  const supportsThinking = currentModel?.supportsThinking ?? false;

  // Fetch available models + restore saved model
  useEffect(() => {
    fetch('/api/ai/models')
      .then((r) => r.json())
      .then((data) => {
        const list: ProviderInfo[] = data.providers || [];
        setProviders(list);
        if (list.length > 0) {
          const saved = localStorage.getItem(MODEL_KEY);
          const allMs = list.flatMap((p) => p.models);
          const initial = saved && allMs.some((m) => m.id === saved) ? saved : allMs[0]?.id || '';
          setSelectedModel(initial);
        }
      })
      .catch(() => {});
  }, []);

  // Save current session when messages change
  useEffect(() => {
    if (messages.length === 0) return;
    setSessions((prev) => {
      const existing = prev.findIndex((s) => s.id === currentSessionId);
      const title =
        messages[0].content.slice(0, 30) + (messages[0].content.length > 30 ? '...' : '');
      const session: ChatSession = {
        id: currentSessionId,
        title,
        messages,
        model: selectedModel,
        createdAt: existing >= 0 ? prev[existing].createdAt : Date.now(),
        updatedAt: Date.now(),
      };
      let next: ChatSession[];
      if (existing >= 0) {
        next = [...prev];
        next[existing] = session;
      } else {
        next = [session, ...prev];
      }
      next.sort((a, b) => b.updatedAt - a.updatedAt);
      persistSessions(next);
      return next;
    });
  }, [messages, currentSessionId, selectedModel]);

  // Scroll to bottom
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, toolStatus]);

  // Focus input
  useEffect(() => {
    inputRef.current?.focus();
  }, [mode]);

  // Close pickers on outside click
  useEffect(() => {
    if (!showModelPicker && !showHistory) return;
    const handler = (e: MouseEvent) => {
      if (
        showModelPicker &&
        modelPickerRef.current &&
        !modelPickerRef.current.contains(e.target as Node)
      ) {
        setShowModelPicker(false);
      }
      if (showHistory && historyRef.current && !historyRef.current.contains(e.target as Node)) {
        setShowHistory(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showModelPicker, showHistory]);

  // ── Mention logic ──
  const pageList = useMemo(() => Object.values(pages), [pages]);

  const pageResults: MentionItem[] = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return pageList
      .filter((p) => !q || p.title.toLowerCase().includes(q))
      .slice(0, 5)
      .map((p) => ({
        type: 'page' as const,
        id: p.id,
        name: p.title || t('common.untitled'),
        icon: p.icon || '',
      }));
  }, [mentionQuery, pageList, t]);

  // Fetch users with debounce
  useEffect(() => {
    if (mentionQuery === null) {
      setUsers([]);
      return;
    }
    clearTimeout(userFetchTimer.current);
    userFetchTimer.current = setTimeout(async () => {
      try {
        const { users: found } = await searchUsers(mentionQuery);
        setUsers(
          found.map((u) => ({
            type: 'user' as const,
            id: u.id,
            name: u.name || u.username,
            icon: '',
            secondary: u.username,
          })),
        );
      } catch {
        setUsers([]);
      }
    }, 150);
    return () => clearTimeout(userFetchTimer.current);
  }, [mentionQuery]);

  const allMentionItems = useMemo(() => [...pageResults, ...users], [pageResults, users]);

  // Reset mention index
  useEffect(() => {
    setMentionIndex(0);
  }, [allMentionItems.length, mentionQuery]);

  // Close mention menu on outside click
  useEffect(() => {
    if (mentionQuery === null) return;
    const handler = (e: MouseEvent) => {
      if (
        mentionMenuRef.current &&
        !mentionMenuRef.current.contains(e.target as Node) &&
        inputRef.current &&
        !inputRef.current.contains(e.target as Node)
      ) {
        setMentionQuery(null);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [mentionQuery]);

  const getProviderForModel = useCallback(
    (modelId: string) => {
      for (const p of providers) {
        if (p.models.some((m) => m.id === modelId)) return p.provider;
      }
      return '';
    },
    [providers],
  );

  // ── @ detection on input ──
  const detectMention = useCallback(() => {
    if (!inputRef.current || composingRef.current) return;
    const textBefore = getTextBeforeCursor(inputRef.current);
    const atIdx = textBefore.lastIndexOf('@');
    if (atIdx !== -1) {
      const charBefore = atIdx > 0 ? textBefore[atIdx - 1] : '';
      const isValid =
        atIdx === 0 || charBefore === ' ' || charBefore === '\n' || charBefore === '\u00A0';
      const query = textBefore.slice(atIdx + 1);
      if (isValid && !query.includes(' ') && !query.includes('\n')) {
        setMentionQuery(query);
        return;
      }
    }
    setMentionQuery(null);
  }, []);

  // ── Insert mention pill into contentEditable ──
  const insertMentionPill = useCallback((item: MentionItem) => {
    const el = inputRef.current;
    if (!el) return;

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;

    const textBefore = getTextBeforeCursor(el);
    const atIdx = textBefore.lastIndexOf('@');
    if (atIdx === -1) return;

    const query = textBefore.slice(atIdx + 1);

    // Walk text nodes to find the @query
    let offset = 0;
    let targetNode: Text | null = null;
    let nodeStart = 0;
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        const len = node.textContent?.length || 0;
        if (offset + len > atIdx) {
          targetNode = node as Text;
          nodeStart = atIdx - offset;
          break;
        }
        offset += len;
      } else if (node instanceof HTMLElement) {
        if (node.classList.contains('ai-mention-pill')) {
          offset += 1 + (node.getAttribute('data-mention-name') || '').length;
        } else if (node.tagName === 'BR') {
          offset += 1;
        } else {
          offset += node.textContent?.length || 0;
        }
      }
    }

    if (!targetNode) return;

    const deleteLen = 1 + query.length;
    const beforeText = targetNode.textContent?.slice(0, nodeStart) || '';
    const afterText = targetNode.textContent?.slice(nodeStart + deleteLen) || '';

    // Create pill element
    const pill = document.createElement('span');
    pill.className = `ai-mention-pill ai-mention-pill-${item.type}`;
    pill.contentEditable = 'false';
    pill.setAttribute('data-mention-type', item.type);
    pill.setAttribute('data-mention-id', item.id);
    pill.setAttribute('data-mention-name', item.name);

    const iconSpan = document.createElement('span');
    iconSpan.className = 'ai-pill-icon';
    if (item.type === 'page') {
      if (item.icon) {
        const glyph = readPageGlyph(item.icon);
        iconSpan.textContent = glyph?.text ?? item.icon;
        if (glyph) iconSpan.style.color = glyph.color;
        iconSpan.classList.add('ai-pill-icon-emoji');
      } else {
        iconSpan.innerHTML = PAGE_ICON_SVG;
        iconSpan.classList.add('ai-pill-icon-svg');
      }
    } else {
      const letter = (item.name || '?').charAt(0).toUpperCase();
      iconSpan.textContent = letter;
      iconSpan.classList.add('ai-pill-icon-avatar');
    }
    pill.appendChild(iconSpan);

    const nameSpan = document.createElement('span');
    nameSpan.className = 'ai-pill-name';
    nameSpan.textContent = item.name;
    pill.appendChild(nameSpan);

    const parent = targetNode.parentNode!;
    const frag = document.createDocumentFragment();
    if (beforeText) frag.appendChild(document.createTextNode(beforeText));
    frag.appendChild(pill);
    const trailingText = document.createTextNode('\u00A0' + afterText);
    frag.appendChild(trailingText);
    parent.replaceChild(frag, targetNode);

    const newRange = document.createRange();
    newRange.setStart(trailingText, 1);
    newRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(newRange);

    setMentionQuery(null);
    el.focus();
  }, []);

  // ── Send message ──
  const handleSend = useCallback(async () => {
    const el = inputRef.current;
    if (!el || loadingRef.current || !selectedModel) return;

    const { text, mentionedPageIds } = parseInputDOM(el);
    const trimmed = text.trim();
    if (!trimmed) return;

    const provider = getProviderForModel(selectedModel);
    if (!provider) return;

    const userMsg: Message = { role: 'user', content: trimmed };
    setMessages((prev) => [...prev, userMsg, { role: 'assistant', content: '' }]);
    el.innerHTML = '';
    setIsEmpty(true);
    loadingRef.current = true;
    setLoading(true);
    setToolStatus(null);
    setMentionQuery(null);

    // Fetch mentioned pages' content
    let mentionedPages: { id: string; title: string; content: string }[] = [];
    if (mentionedPageIds.length > 0) {
      const fetched = await Promise.all(
        mentionedPageIds.map(async (id) => {
          try {
            const data = await api.fetchPage(id);
            return { id, title: data.title || '', content: data.content || '' };
          } catch {
            return { id, title: '', content: '' };
          }
        }),
      );
      mentionedPages = fetched.filter((c) => c.content);
    }

    const allMessages = [...messagesRef.current, userMsg];
    const pc = pageContextRef.current;
    const ic = includeContextRef.current;

    try {
      const thinkingParam = thinkingEnabled && supportsThinking;
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          model: selectedModel,
          messages: allMessages.map((m) => ({ role: m.role, content: m.content })),
          pageContext: ic && pc ? pc : null,
          mentionedPages: mentionedPages.length > 0 ? mentionedPages : undefined,
          promptType: 'chat',
          thinking: thinkingParam,
        }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        let errMsg = t('aiChat.requestFailedWithStatus', { status: res.status });
        try {
          const errJson = JSON.parse(errText);
          if (errJson.error) errMsg = errJson.error;
        } catch {
          if (errText) errMsg = errText.slice(0, 200);
        }
        setMessages((prev) => {
          const copy = [...prev];
          copy[copy.length - 1] = {
            role: 'assistant',
            content: t('aiChat.errorPrefix', { message: errMsg }),
          };
          return copy;
        });
        loadingRef.current = false;
        setLoading(false);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        setMessages((prev) => {
          const copy = [...prev];
          copy[copy.length - 1] = { role: 'assistant', content: t('aiChat.readResponseFailed') };
          return copy;
        });
        loadingRef.current = false;
        setLoading(false);
        return;
      }

      const decoder = new TextDecoder();
      let assistantText = '';
      let thinkingText = '';
      let toolCallsList: { name: string; label: string }[] = [];
      let segments: ContentSegment[] = [];
      let buffer = '';

      const buildMsg = (): Message => ({
        role: 'assistant',
        content: assistantText,
        thinking: thinkingText || undefined,
        toolCalls: toolCallsList.length > 0 ? [...toolCallsList] : undefined,
        segments: segments.length > 0 ? [...segments] : undefined,
      });

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const data = JSON.parse(line.slice(6));
            switch (data.type) {
              case 'thinking':
                thinkingText += data.text;
                setMessages((prev) => {
                  const copy = [...prev];
                  copy[copy.length - 1] = buildMsg();
                  return copy;
                });
                break;
              case 'token': {
                assistantText += data.text;
                const last = segments[segments.length - 1];
                if (last && last.type === 'text') {
                  segments = [
                    ...segments.slice(0, -1),
                    { type: 'text', text: last.text + data.text },
                  ];
                } else {
                  segments = [...segments, { type: 'text', text: data.text }];
                }
                setMessages((prev) => {
                  const copy = [...prev];
                  copy[copy.length - 1] = buildMsg();
                  return copy;
                });
                break;
              }
              case 'tool_start':
                setToolStatus(`${getToolLabel(data.name, t)}...`);
                if (!toolCallsList.some((c) => c.name === data.name)) {
                  toolCallsList = [
                    ...toolCallsList,
                    { name: data.name, label: getToolLabel(data.name, t) },
                  ];
                  segments = [
                    ...segments,
                    { type: 'tool', name: data.name, label: getToolLabel(data.name, t) },
                  ];
                  setMessages((prev) => {
                    const copy = [...prev];
                    copy[copy.length - 1] = buildMsg();
                    return copy;
                  });
                }
                break;
              case 'tool_exec':
                setToolStatus(t('aiChat.toolExecuting', { tool: getToolLabel(data.name, t) }));
                break;
              case 'tool_result':
                setToolStatus(null);
                if (['update_blocks', 'create_page'].includes(data.name)) {
                  onPageModifiedRef.current?.();
                }
                break;
              case 'error':
                assistantText += `\n\n${t('aiChat.errorPrefix', { message: data.message })}`;
                segments = [
                  ...segments,
                  {
                    type: 'text',
                    text: `\n\n${t('aiChat.errorPrefix', { message: data.message })}`,
                  },
                ];
                setMessages((prev) => {
                  const copy = [...prev];
                  copy[copy.length - 1] = buildMsg();
                  return copy;
                });
                break;
              case 'done':
                break;
            }
          } catch {}
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : t('aiChat.networkError');
      setMessages((prev) => {
        const copy = [...prev];
        copy[copy.length - 1] = {
          role: 'assistant',
          content: t('aiChat.errorPrefix', { message: msg }),
        };
        return copy;
      });
    }

    loadingRef.current = false;
    setLoading(false);
    setToolStatus(null);
  }, [selectedModel, getProviderForModel, thinkingEnabled, supportsThinking, t]);

  // ── Keyboard handling ──
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (composingRef.current) return;

      if (mentionQuery !== null && allMentionItems.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setMentionIndex((prev) => Math.min(prev + 1, allMentionItems.length - 1));
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setMentionIndex((prev) => Math.max(prev - 1, 0));
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          insertMentionPill(allMentionItems[mentionIndex]);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setMentionQuery(null);
          return;
        }
      }

      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    },
    [handleSend, mentionQuery, allMentionItems, mentionIndex, insertMentionPill],
  );

  // ── Session management ──
  const handleNewChat = useCallback(() => {
    setMessages([]);
    setToolStatus(null);
    setCurrentSessionId(generateId());
    if (inputRef.current) inputRef.current.innerHTML = '';
  }, []);

  const handleLoadSession = useCallback(
    (session: ChatSession) => {
      setMessages(session.messages);
      setCurrentSessionId(session.id);
      setToolStatus(null);
      setShowHistory(false);
      // Restore model if available
      if (session.model && allModels.some((m) => m.id === session.model)) {
        setSelectedModel(session.model);
      }
      if (inputRef.current) inputRef.current.innerHTML = '';
    },
    [allModels],
  );

  const handleDeleteSession = useCallback(
    (sessionId: string, e: React.MouseEvent) => {
      e.stopPropagation();
      setSessions((prev) => {
        const next = prev.filter((s) => s.id !== sessionId);
        persistSessions(next);
        return next;
      });
      if (sessionId === currentSessionId) {
        setMessages([]);
        setCurrentSessionId(generateId());
      }
    },
    [currentSessionId],
  );

  const handleSelectModel = useCallback((modelId: string) => {
    setSelectedModel(modelId);
    localStorage.setItem(MODEL_KEY, modelId);
    setShowModelPicker(false);
  }, []);

  const handleToggleThinking = useCallback(() => {
    setThinkingEnabled((prev) => {
      const next = !prev;
      localStorage.setItem(THINKING_KEY, String(next));
      return next;
    });
  }, []);

  const handleCopy = (text: string, idx: number) => {
    navigator.clipboard.writeText(text);
    setCopiedIdx(idx);
    setTimeout(() => setCopiedIdx(null), 1500);
  };

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    e.preventDefault();
    const text = e.clipboardData.getData('text/plain');
    document.execCommand('insertText', false, text);
  }, []);

  // Check if input is empty for placeholder & send button
  const [isEmpty, setIsEmpty] = useState(true);
  const checkEmpty = useCallback(() => {
    if (!inputRef.current) return;
    const text = inputRef.current.textContent || '';
    setIsEmpty(!text.trim());
  }, []);

  // Conversation title from first user message
  const chatTitle =
    messages.length > 0
      ? messages[0].content.slice(0, 24) + (messages[0].content.length > 24 ? '...' : '')
      : t('aiChat.newChat');

  const hasPages = pageResults.length > 0;
  const hasUsers = users.length > 0;

  return (
    <div className={`ai-chat ai-chat-${mode}`}>
      {/* Header */}
      <div className="ai-chat-header">
        <div className="ai-chat-header-left" ref={historyRef}>
          <div className="ai-avatar">
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path
                d="M12 2L9.5 9.5 2 12l7.5 2.5L12 22l2.5-7.5L22 12l-7.5-2.5L12 2z"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <button className="ai-chat-title-btn" onClick={() => setShowHistory(!showHistory)}>
            <span>{chatTitle}</span>
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="currentColor"
              className={`ai-history-chevron${showHistory ? ' open' : ''}`}
            >
              <path d="M4.238 6.722a.625.625 0 0 1 .884-.884L8 8.716l2.878-2.878a.625.625 0 0 1 .884.884l-3.32 3.32a.625.625 0 0 1-.884 0z" />
            </svg>
          </button>
          {showHistory && (
            <div className="ai-history-dropdown">
              <div className="ai-history-header">
                <span>{t('aiChat.historyTitle')}</span>
              </div>
              {sessions.length === 0 ? (
                <div className="ai-history-empty">{t('aiChat.historyEmpty')}</div>
              ) : (
                <div className="ai-history-list">
                  {sessions.map((s) => (
                    <div
                      key={s.id}
                      className={`ai-history-item${s.id === currentSessionId ? ' active' : ''}`}
                      onClick={() => handleLoadSession(s)}
                    >
                      <div className="ai-history-item-info">
                        <span className="ai-history-item-title">{s.title}</span>
                        <span className="ai-history-item-date">
                          {formatDate(s.updatedAt, locale, t)}
                        </span>
                      </div>
                      <button
                        className="ai-history-item-delete"
                        onClick={(e) => handleDeleteSession(s.id, e)}
                        title={t('aiChat.deleteHistory')}
                      >
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
                          <path d="M12.642 3.358a.625.625 0 0 0-.884 0L8 7.116 4.242 3.358a.625.625 0 1 0-.884.884L7.116 8l-3.758 3.758a.625.625 0 0 0 .884.884L8 8.884l3.758 3.758a.625.625 0 1 0 .884-.884L8.884 8l3.758-3.758a.625.625 0 0 0 0-.884" />
                        </svg>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        <div className="ai-chat-header-actions">
          <button className="ai-header-btn" onClick={handleNewChat} title={t('aiChat.newAiChat')}>
            <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor">
              <path d="m16.774 4.341-.59.589-1.109-1.11.596-.594a.784.784 0 0 1 1.103 0c.302.302.302.8 0 1.102z" />
              <path d="M8.65 12.462l6.816-6.813-1.11-1.11-6.822 6.808a1.1 1.1 0 0 0-.236.393l-.289.932c-.052.196.131.38.315.314l.932-.288a.9.9 0 0 0 .394-.236" />
              <path d="M4.375 6.25c0-1.036.84-1.875 1.875-1.875H11a.625.625 0 1 0 0-1.25H6.25A3.125 3.125 0 0 0 3.125 6.25v7.5c0 1.726 1.4 3.125 3.125 3.125h7.5c1.726 0 3.125-1.4 3.125-3.125V9a.625.625 0 1 0-1.25 0v4.75c0 1.036-.84 1.875-1.875 1.875h-7.5a1.875 1.875 0 0 1-1.875-1.875z" />
            </svg>
          </button>
          <button
            className="ai-header-btn"
            onClick={onToggleMode}
            title={mode === 'popup' ? t('aiChat.switchToSidebar') : t('aiChat.switchToPopup')}
          >
            {mode === 'popup' ? (
              <BsReverseLayoutSidebarInsetReverse />
            ) : (
              <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor">
                <path d="M11.93 9.125a.5.5 0 0 0-.5.5v3.75a.5.5 0 0 0 .5.5h3.145a.5.5 0 0 0 .5-.5v-3.75a.5.5 0 0 0-.5-.5z" />
                <path d="M4.5 4.125A2.125 2.125 0 0 0 2.375 6.25v7.5c0 1.174.951 2.125 2.125 2.125h11a2.125 2.125 0 0 0 2.125-2.125v-7.5A2.125 2.125 0 0 0 15.5 4.125zM3.625 6.25c0-.483.392-.875.875-.875h11c.483 0 .875.392.875.875v7.5a.875.875 0 0 1-.875.875h-11a.875.875 0 0 1-.875-.875z" />
              </svg>
            )}
          </button>
          <button className="ai-header-btn" onClick={onClose} title={t('aiChat.hideChat')}>
            <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor">
              <path d="M4 9.375a.625.625 0 1 0 0 1.25h12a.625.625 0 1 0 0-1.25z" />
            </svg>
          </button>
        </div>
      </div>

      {/* Messages */}
      <div className="ai-messages">
        {messages.length === 0 && (
          <div className="ai-empty">
            <div className="ai-empty-icon">
              <svg
                width="36"
                height="36"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1"
                opacity="0.4"
              >
                <path
                  d="M12 2L9.5 9.5 2 12l7.5 2.5L12 22l2.5-7.5L22 12l-7.5-2.5L12 2z"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <span>{t('aiChat.emptyPrompt')}</span>
          </div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`ai-msg ai-msg-${m.role}`}>
            {m.role === 'user' ? (
              <div className="ai-msg-bubble">{m.content}</div>
            ) : (
              <>
                {m.thinking && (
                  <ThinkingBlock
                    text={m.thinking}
                    isStreaming={loading && i === messages.length - 1 && !m.content}
                  />
                )}
                {m.segments && m.segments.length > 0 ? (
                  m.segments.map((seg, j) =>
                    seg.type === 'text' ? (
                      <div
                        key={j}
                        className="ai-msg-content ai-markdown"
                        dangerouslySetInnerHTML={{ __html: renderMarkdown(seg.text) }}
                      />
                    ) : (
                      <div key={j} className="ai-tool-inline">
                        <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                          <path d="M7.3 1.075a1.25 1.25 0 0 1 1.4 0l1.225.817a1.25 1.25 0 0 0 .559.2l1.46.2a1.25 1.25 0 0 1 .99.99l.2 1.46c.03.202.1.392.2.559l.817 1.224a1.25 1.25 0 0 1 0 1.401l-.816 1.224a1.25 1.25 0 0 0-.201.56l-.2 1.459a1.25 1.25 0 0 1-.99.99l-1.46.2a1.25 1.25 0 0 0-.56.201l-1.224.816a1.25 1.25 0 0 1-1.401 0l-1.224-.816a1.25 1.25 0 0 0-.56-.2l-1.459-.2a1.25 1.25 0 0 1-.99-.99l-.2-1.46a1.25 1.25 0 0 0-.201-.56L1.075 8.7a1.25 1.25 0 0 1 0-1.401l.816-1.224a1.25 1.25 0 0 0 .2-.56l.2-1.459a1.25 1.25 0 0 1 .99-.99l1.46-.2a1.25 1.25 0 0 0 .56-.201z" />
                        </svg>
                        <span>{seg.label}</span>
                      </div>
                    ),
                  )
                ) : m.content ? (
                  <div
                    className="ai-msg-content ai-markdown"
                    dangerouslySetInnerHTML={{ __html: renderMarkdown(m.content) }}
                  />
                ) : loading ? (
                  <div className="ai-msg-skeleton">
                    <div className="ai-skeleton-line" style={{ width: '100%' }} />
                    <div className="ai-skeleton-line" style={{ width: '80%' }} />
                  </div>
                ) : null}
                {m.content && !(loading && i === messages.length - 1) && (
                  <div className="ai-msg-actions">
                    <button
                      className="ai-action-btn"
                      onClick={() => handleCopy(m.content, i)}
                      title={t('aiChat.copyResponse')}
                    >
                      {copiedIdx === i ? (
                        <svg
                          width="15"
                          height="15"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      ) : (
                        <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor">
                          <path d="M3.25 1.375c-1.036 0-1.875.84-1.875 1.875v6c0 1.036.84 1.875 1.875 1.875h1.625v1.625c0 1.036.84 1.875 1.875 1.875h6c1.036 0 1.875-.84 1.875-1.875v-6c0-1.036-.84-1.875-1.875-1.875h-1.625V3.25c0-1.036-.84-1.875-1.875-1.875zM2.625 3.25c0-.345.28-.625.625-.625h6c.345 0 .625.28.625.625v1.625H6.75c-1.036 0-1.875.84-1.875 1.875v3.125H3.25a.625.625 0 0 1-.625-.625zm3.5 3.5c0-.345.28-.625.625-.625h6c.345 0 .625.28.625.625v6c0 .345-.28.625-.625.625h-6a.625.625 0 0 1-.625-.625z" />
                        </svg>
                      )}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        ))}
        {toolStatus && (
          <div className="ai-tool-status">
            <span className="ai-tool-spinner" />
            {toolStatus}
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Input Area */}
      <div className="ai-input-area">
        <div className="ai-input-card">
          {/* Context chip: current page */}
          {pageContext && includeContext && (
            <div className="ai-context-chips">
              <button className="ai-context-chip" onClick={() => setIncludeContext(false)}>
                <span className="ai-chip-icon">{'\uD83D\uDCC4'}</span>
                <span className="ai-chip-label">
                  {pageContext.title || t('aiChat.currentPage')}
                </span>
                <svg
                  className="ai-chip-x"
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="currentColor"
                >
                  <path d="M12.642 3.358a.625.625 0 0 0-.884 0L8 7.116 4.242 3.358a.625.625 0 1 0-.884.884L7.116 8l-3.758 3.758a.625.625 0 0 0 .884.884L8 8.884l3.758 3.758a.625.625 0 1 0 .884-.884L8.884 8l3.758-3.758a.625.625 0 0 0 0-.884" />
                </svg>
              </button>
            </div>
          )}

          {/* Mention dropdown */}
          {mentionQuery !== null && allMentionItems.length > 0 && (
            <div className="ai-mention-menu" ref={mentionMenuRef}>
              {hasPages && (
                <>
                  <div className="ai-mention-section">{t('aiChat.mentionPages')}</div>
                  {pageResults.map((item, i) => (
                    <div
                      key={`p-${item.id}`}
                      className={`ai-mention-item${i === mentionIndex ? ' selected' : ''}`}
                      onMouseEnter={() => setMentionIndex(i)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        insertMentionPill(item);
                      }}
                    >
                      <MentionIcon item={item} />
                      <span className="ai-mention-item-name">{item.name}</span>
                    </div>
                  ))}
                </>
              )}
              {hasUsers && (
                <>
                  <div className="ai-mention-section">{t('aiChat.mentionUsers')}</div>
                  {users.map((item, j) => {
                    const idx = pageResults.length + j;
                    return (
                      <div
                        key={`u-${item.id}`}
                        className={`ai-mention-item${idx === mentionIndex ? ' selected' : ''}`}
                        onMouseEnter={() => setMentionIndex(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          insertMentionPill(item);
                        }}
                      >
                        <MentionIcon item={item} />
                        <span className="ai-mention-item-name">{item.name}</span>
                        {item.secondary && item.secondary !== item.name && (
                          <span className="ai-mention-item-secondary">@{item.secondary}</span>
                        )}
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          )}

          {/* ContentEditable input */}
          <div
            ref={inputRef}
            className={`ai-input ai-input-ce${isEmpty ? ' is-empty' : ''}`}
            contentEditable
            suppressContentEditableWarning
            data-placeholder={t('aiChat.inputPlaceholder')}
            onInput={() => {
              detectMention();
              checkEmpty();
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              detectMention();
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            spellCheck={false}
          />

          <div className="ai-input-toolbar">
            <div className="ai-toolbar-left">
              {providers.length === 0 && <span className="ai-no-key">{t('aiChat.noApiKey')}</span>}
            </div>
            <div className="ai-toolbar-right" ref={modelPickerRef}>
              <button
                className="ai-model-btn"
                onClick={() => setShowModelPicker(!showModelPicker)}
                disabled={providers.length === 0}
              >
                {currentModel?.name || t('aiChat.selectModel')}
              </button>
              {showModelPicker && (
                <div className="ai-model-picker">
                  {providers.map((p) => (
                    <div key={p.provider} className="ai-model-group">
                      <div className="ai-model-group-label">{p.name}</div>
                      {p.models.map((m) => (
                        <button
                          key={m.id}
                          className={`ai-model-option${m.id === selectedModel ? ' selected' : ''}`}
                          onClick={() => handleSelectModel(m.id)}
                        >
                          {m.name}
                          {m.id === selectedModel && (
                            <svg
                              width="14"
                              height="14"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.5"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          )}
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              )}
              <button
                className={`ai-thinking-btn${thinkingEnabled && supportsThinking ? ' active' : ''}${!supportsThinking ? ' disabled' : ''}`}
                onClick={handleToggleThinking}
                disabled={!supportsThinking}
                title={
                  supportsThinking
                    ? thinkingEnabled
                      ? t('aiChat.thinkingDisable')
                      : t('aiChat.thinkingEnable')
                    : t('aiChat.thinkingUnsupported')
                }
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                  <path d="M8 1.385c-2.23 0-4.035 1.793-4.035 3.985 0 .782.193 1.525.56 2.147.09.161.181.312.281.473.454.725.86 1.386.86 2.08a.63.63 0 0 0 .624.625.63.63 0 0 0 .625-.625c.01-1.064-.553-1.972-1.041-2.75l-.27-.448a3 3 0 0 1-.389-1.512C5.215 3.853 6.46 2.625 8 2.625s2.785 1.228 2.785 2.735c0 .558-.137 1.084-.39 1.512l-.269.449-.01.016c-.475.773-1.03 1.675-1.03 2.723a.63.63 0 0 0 .55.62v.015h.074a.63.63 0 0 0 .625-.625c0-.684.406-1.355.859-2.08v-.002l.001-.001q.067-.117.139-.233t.141-.237c.367-.622.56-1.365.56-2.147 0-2.202-1.815-3.985-4.035-3.985m-1.6 10.19a.63.63 0 0 0-.625.625.63.63 0 0 0 .625.625h3.2a.63.63 0 0 0 .625-.625.63.63 0 0 0-.625-.625zm.8 1.8a.63.63 0 0 0-.625.625.63.63 0 0 0 .625.625h1.6A.63.63 0 0 0 9.425 14a.63.63 0 0 0-.625-.625z" />
                </svg>
              </button>
              <button
                className="ai-send-btn"
                onClick={handleSend}
                disabled={isEmpty || loading || providers.length === 0}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                  <path d="M8.53 2.22a.75.75 0 0 0-1.06 0L3.15 6.54A.75.75 0 0 0 4.21 7.6l3.04-3.04v8.737c0 .388.336.703.75.703s.75-.315.75-.703V4.56l3.04 3.04a.75.75 0 0 0 1.06-1.061z" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function getToolLabel(
  name: string,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  switch (name) {
    case 'search_pages':
      return t('aiChat.tool.searchPages');
    case 'read_page':
      return t('aiChat.tool.readPage');
    case 'create_page':
      return t('aiChat.tool.createPage');
    case 'update_blocks':
      return t('aiChat.tool.updateBlocks');
    default:
      return name;
  }
}
