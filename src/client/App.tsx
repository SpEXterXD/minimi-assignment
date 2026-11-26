import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ArrowUpRight, CircleAlert, Menu, Notebook, Plus, Settings2, Square, Trash2, X } from 'lucide-react';
import { AnimatePresence, domAnimation, LazyMotion, MotionConfig, useReducedMotion } from 'motion/react';
import * as m from 'motion/react-m';
import Message, { type ChatMessage } from './Message.tsx';
import { consumeTurnStream } from './chat-stream.ts';
import { shouldApplyHydration } from './chat-state.ts';
import type { Citation, ComparisonResult } from '../shared/chat-events.ts';
import type { HealthResponse } from '../shared/health.ts';

interface ConversationSummary {
  conversationId: string;
  messageCount: number;
  lastActivityUtc: string;
  preview: string;
}

type LoadState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; health: HealthResponse };

const CONVERSATION_KEY = 'minimi.conversationId';
const TIMEZONE_KEY = 'minimi.timezone';

function conversationInUrl(): string | null {
  return new URLSearchParams(window.location.search).get('conversation');
}

function conversationHref(id: string | null): string {
  const url = new URL(window.location.href);
  if (id === null) url.searchParams.delete('conversation');
  else url.searchParams.set('conversation', id);
  return url.pathname + url.search + url.hash;
}

function updateConversationUrl(id: string | null, mode: 'pushState' | 'replaceState'): void {
  if (conversationInUrl() !== id) window.history[mode](null, '', conversationHref(id));
}

function browserTimezone(): string {
  const stored = window.localStorage.getItem(TIMEZONE_KEY);
  if (stored !== null && stored.length > 0) return stored;
  const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const timezone = resolved.length > 0 ? resolved : 'UTC';
  window.localStorage.setItem(TIMEZONE_KEY, timezone);
  return timezone;
}

const PROMPTS = [
  { title: 'Compare Neon and Supabase', prompt: 'Compare Neon and Supabase for hosting Postgres. What are the trade-offs?' },
  { title: 'Recall yesterday’s questions', prompt: 'What did I ask you yesterday?' },
  { title: 'Recheck Postgres pricing', prompt: 'Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?' },
];

const dayLabel = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const notebookDate = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

function Brand() {
  return <div className="brand" translate="no"><span className="brand-mark" aria-hidden="true"><Notebook size={20} /></span> Minimi</div>;
}

type DeleteTarget = { kind: 'conversation'; id: string; title: string } | { kind: 'all' };

function Modal({ label, onClose, className = '', children }: {
  label: string;
  onClose(): void;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => { dialog?.close(); };
  }, []);
  return (
    <dialog
      ref={ref}
      className={`modal ${className}`}
      aria-label={label}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <m.div className="modal-panel" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
        {children}
      </m.div>
    </dialog>
  );
}

export default function App() {
  const reduceMotion = useReducedMotion();
  const [compact, setCompact] = useState(() => window.matchMedia('(max-width: 760px)').matches);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [loadingThread, setLoadingThread] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const followLatestRef = useRef(true);
  const threadRef = useRef<HTMLDivElement>(null);
  const [health, setHealth] = useState<LoadState>({ phase: 'loading' });
  const [conversationId, setConversationId] = useState<string | null>(() =>
    conversationInUrl() ?? window.localStorage.getItem(CONVERSATION_KEY),
  );
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState(false);
  const [streamStage, setStreamStage] = useState<{ stage: string; note: string | null } | null>(null);
  const [turnError, setTurnError] = useState<{ code: string; message: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<DeleteTarget | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  // Stable identity for live updates (review finding 2): the streaming
  // assistant message is targeted by index, never by "last entry".
  const streamingTargetRef = useRef<number | null>(null);
  const sendingRef = useRef(false);
  const pendingHistory = useRef<{ id: string | null } | null>(null);
  const conversationIdRef = useRef<string | null>(conversationId);

  const refreshHealth = useCallback(async () => {
    setHealth({ phase: 'loading' });
    try {
      const response = await fetch('/api/health', { headers: { accept: 'application/json' } });
      if (!response.ok) throw new Error(`API returned HTTP ${response.status}`);
      setHealth({ phase: 'ready', health: (await response.json()) as HealthResponse });
    } catch (error) {
      setHealth({ phase: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }, []);

  const refreshConversations = useCallback(async () => {
    try {
      const response = await fetch('/api/conversations', { headers: { accept: 'application/json' } });
      if (!response.ok) return;
      const data = (await response.json()) as { conversations: ConversationSummary[] };
      setConversations(data.conversations);
    } catch {
      // Listing is best-effort; chat still works without it.
    }
  }, []);

  const showConversation = useCallback((id: string | null) => {
    setHistoryOpen(false);
    if (id === conversationIdRef.current && id !== null) return;
    followLatestRef.current = true;
    setScrolledUp(false);
    setLoadingThread(id !== null);
    setDraftError(false);
    conversationIdRef.current = id;
    setConversationId(id);
    setMessages([]);
    setTurnError(null);
    setStreamStage(null);
    if (id === null) window.localStorage.removeItem(CONVERSATION_KEY);
    else window.localStorage.setItem(CONVERSATION_KEY, id);
  }, []);

  const loadConversation = useCallback(async (fetchedId: string) => {
    setLoadingThread(true);
    try {
      const response = await fetch(`/api/conversations/${encodeURIComponent(fetchedId)}/messages`);
      if (!response.ok) return;
      const data = (await response.json()) as {
        messages: Array<{
          id: string;
          role: 'user' | 'assistant';
          content: string;
          status: string;
          citations: Citation[];
          unresolvedAliases: string[];
          verification?: 'checked' | 'unchecked' | 'explanation';
          comparison?: ComparisonResult;
          relatedHistory?: Array<{
            ref: string;
            messageId: string;
            conversationId: string;
            localDate: string;
            role: string;
            status: string;
            origin: string;
            content: string;
            available?: boolean;
          }>;
        }>;
      };
      // Deferred or stale reads must never erase the active streaming answer,
      // a newly selected conversation, or new-conversation state.
      if (!shouldApplyHydration({
        streaming: sendingRef.current,
        currentConversationId: conversationIdRef.current,
        fetchedConversationId: fetchedId,
      })) {
        return;
      }
      if (data.messages.length === 0) {
        updateConversationUrl(null, 'replaceState');
        showConversation(null);
        return;
      }
      setMessages(
        data.messages.map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          status: message.status === 'cancelled' ? 'cancelled' : message.status === 'failed' ? 'failed' : 'complete',
          citations: message.citations,
          unresolvedAliases: message.unresolvedAliases,
          sources: [],
          verification: message.verification ?? null,
          comparison: message.comparison ?? null,
          relatedHistory: message.relatedHistory ?? [],
        })),
      );
    } catch {
      // Startup persistence load is best-effort; the chat still works.
    } finally {
      if (conversationIdRef.current === fetchedId) setLoadingThread(false);
    }
  }, [showConversation]);

  useEffect(() => {
    void refreshHealth();
    void refreshConversations();
  }, [refreshHealth, refreshConversations]);

  useEffect(() => {
    if (conversationId !== null && !sendingRef.current) void loadConversation(conversationId);
  }, [conversationId, loadConversation]);

  useEffect(() => {
    const query = window.matchMedia('(max-width: 760px)');
    const update = () => {
      setCompact(query.matches);
      if (!query.matches) setHistoryOpen(false);
    };
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  useLayoutEffect(() => {
    const textarea = composerRef.current;
    if (textarea === null || CSS.supports('field-sizing', 'content')) return;
    textarea.style.height = '0';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
  }, [draft]);

  useEffect(() => {
    const thread = threadRef.current;
    if (thread === null) return;
    const observer = new ResizeObserver(() => {
      const scroller = scrollRef.current;
      if (followLatestRef.current && scroller !== null) scroller.scrollTop = scroller.scrollHeight;
    });
    observer.observe(thread);
    return () => observer.disconnect();
  }, []);

  const jumpToLatest = (smooth: boolean) => {
    followLatestRef.current = true;
    setScrolledUp(false);
    const scroller = scrollRef.current;
    scroller?.scrollTo({ top: scroller.scrollHeight, behavior: smooth && !reduceMotion ? 'smooth' : 'instant' });
  };

  const updateStreamingMessage = useCallback((mutate: (message: ChatMessage) => ChatMessage) => {
    setMessages((current) => {
      const target = streamingTargetRef.current;
      if (target === null || target >= current.length) return current;
      const next = [...current];
      const existing = next[target];
      if (existing === undefined || existing.role !== 'assistant') return current;
      next[target] = mutate(existing);
      return next;
    });
  }, []);

  useEffect(() => {
    updateConversationUrl(conversationIdRef.current, 'replaceState');
    const navigate = () => {
      const id = conversationInUrl();
      if (sendingRef.current) {
        pendingHistory.current = { id };
        abortRef.current?.abort();
      } else {
        showConversation(id);
      }
    };
    window.addEventListener('popstate', navigate);
    return () => window.removeEventListener('popstate', navigate);
  }, [showConversation]);

  const send = useCallback(async () => {
    const text = draft.trim();
    if (sendingRef.current) return;
    if (text.length === 0) {
      setDraftError(true);
      composerRef.current?.focus();
      return;
    }
    setDraftError(false);
    followLatestRef.current = true;
    setScrolledUp(false);
    setLoadingThread(false);
    setDraft('');
    const sentDraft = text;
    sendingRef.current = true;
    setSending(true);
    setTurnError(null);
    setStreamStage({ stage: 'planning', note: null });
    const userMessage: ChatMessage = { id: null, clientKey: crypto.randomUUID(), role: 'user', content: text, status: 'complete', citations: [], unresolvedAliases: [], sources: [], verification: null, comparison: null, relatedHistory: [] };
    const assistantMessage: ChatMessage = { id: null, clientKey: crypto.randomUUID(), role: 'assistant', content: '', status: 'streaming', citations: [], unresolvedAliases: [], sources: [], verification: null, comparison: null, relatedHistory: [] };
    streamingTargetRef.current = null;
    setMessages((current) => {
      streamingTargetRef.current = current.length + 1;
      return [...current, userMessage, assistantMessage];
    });

    const controller = new AbortController();
    abortRef.current = controller;
    const finishStreaming = (status: 'cancelled' | 'failed' | 'complete') => {
      setStreamStage(null);
      updateStreamingMessage((message) => (message.status === 'streaming' ? { ...message, status } : message));
    };
    const restoreDraftForRetry = (): void => {
      // A failed send keeps the user's draft usable instead of trapping it.
      setDraft((current) => (current.trim().length === 0 ? sentDraft : current));
      composerRef.current?.focus();
    };
    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({
          ...(conversationIdRef.current !== null ? { conversationId: conversationIdRef.current } : {}),
          message: text,
          timezone: browserTimezone(),
        }),
        signal: controller.signal,
      });
      if (!response.ok || response.body === null) {
        const detail = response.ok ? 'empty stream' : `HTTP ${response.status}`;
        throw new Error(detail);
      }
      await consumeTurnStream(response.body, controller.signal, {
        onEvent: (event) => {
          switch (event.type) {
            case 'run_started': {
              // Assign the conversation id WITHOUT triggering hydration mid-turn
              // (the hydration effect skips while sendingRef is true).
              conversationIdRef.current = event.conversationId;
              setConversationId(event.conversationId);
              window.localStorage.setItem(CONVERSATION_KEY, event.conversationId);
              if (pendingHistory.current === null) updateConversationUrl(event.conversationId, 'pushState');
              break;
            }
            case 'status':
              setStreamStage({ stage: event.stage, note: event.note ?? null });
              break;
            case 'answer_delta':
              setStreamStage(null);
              updateStreamingMessage((message) => ({ ...message, content: message.content + event.text }));
              break;
            case 'sources':
              updateStreamingMessage((message) => ({ ...message, sources: event.sources }));
              break;
            case 'comparison':
              // Rows appear only after server-side validation; the buffered
              // provider JSON itself is never rendered.
              updateStreamingMessage((message) => ({ ...message, comparison: event.comparison }));
              break;
            case 'done':
              updateStreamingMessage((message) => ({
                ...message,
                id: event.messageId,
                status: 'complete',
                citations: event.citations,
                unresolvedAliases: event.unresolvedAliases,
                verification: event.verification,
              }));
              break;
            case 'error':
              setTurnError({ code: event.code, message: event.message });
              finishStreaming(event.code === 'cancelled' ? 'cancelled' : 'failed');
              if (event.code !== 'cancelled') restoreDraftForRetry();
              break;
            default:
              break;
          }
        },
        onFinished: () => {
          setStreamStage(null);
          void refreshConversations();
        },
        onDisconnected: () => {
          setTurnError({ code: 'connection', message: 'The response stream ended without a final result. The answer may be incomplete; your message is kept below for retry.' });
          finishStreaming('failed');
          restoreDraftForRetry();
        },
        onAborted: () => {
          setTurnError({ code: 'cancelled', message: 'Stopped. The run was cancelled; partial output is kept.' });
          finishStreaming('cancelled');
        },
        onError: (message) => {
          setTurnError({ code: 'connection', message });
          finishStreaming('failed');
          restoreDraftForRetry();
        },
      });
    } catch (error) {
      const aborted = error instanceof DOMException && error.name === 'AbortError';
      if (aborted) {
        setTurnError({ code: 'cancelled', message: 'Stopped. The run was cancelled; partial output is kept.' });
        finishStreaming('cancelled');
      } else {
        setTurnError({ code: 'connection', message: error instanceof Error ? error.message : String(error) });
        finishStreaming('failed');
        restoreDraftForRetry();
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
      abortRef.current = null;
      if (pendingHistory.current !== null) {
        const next = pendingHistory.current;
        pendingHistory.current = null;
        showConversation(next.id);
      }
      void refreshConversations();
    }
  }, [draft, updateStreamingMessage, refreshConversations, showConversation]);

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const newConversation = useCallback(() => {
    if (sendingRef.current) return;
    updateConversationUrl(null, 'pushState');
    showConversation(null);
    if (!compact) composerRef.current?.focus();
  }, [compact, showConversation]);

  const confirmDeletion = async () => {
    if (sendingRef.current || confirmDelete === null || deleteBusy) return;
    const target = confirmDelete;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const url = target.kind === 'all' ? '/api/local-data' : `/api/conversations/${encodeURIComponent(target.id)}`;
      const response = await fetch(url, { method: 'DELETE' });
      if (!response.ok) throw new Error('The delete request failed. Try again.');
      if (target.kind === 'all' || conversationIdRef.current === target.id) {
        updateConversationUrl(null, 'replaceState');
        showConversation(null);
      }
      if (target.kind === 'conversation' && conversationIdRef.current !== null) {
        void loadConversation(conversationIdRef.current);
      }
      setConfirmDelete(null);
      void refreshConversations();
      void refreshHealth();
    } catch {
      setDeleteError('Minimi could not delete the data. Please try again.');
    } finally {
      setDeleteBusy(false);
    }
  };

  const openDelete = (target: DeleteTarget) => {
    setDeleteError(null);
    setConfirmDelete(target);
  };

  const historyPanel = (
    <>
      <button type="button" className="new-chat" onClick={newConversation} disabled={sending}>
        <Plus size={18} /> New conversation
      </button>
      <nav className="conversation-list" aria-label="Stored conversations">
        <div className="sidebar-label">Conversation history</div>
        {conversations.length > 0 ? (
          <ul>
            {conversations.map((entry) => (
              <li key={entry.conversationId} className={entry.conversationId === conversationId ? 'current' : ''}>
                <a
                  className="conversation-link"
                  href={conversationHref(entry.conversationId)}
                  aria-current={entry.conversationId === conversationId ? 'page' : undefined}
                  aria-disabled={sending || undefined}
                  title={entry.preview}
                  onClick={(event) => {
                    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    if (sendingRef.current) return;
                    updateConversationUrl(entry.conversationId, 'pushState');
                    showConversation(entry.conversationId);
                  }}
                >
                  <span className="conversation-preview">{entry.preview}</span>
                  <time className="conversation-date" dateTime={entry.lastActivityUtc}>
                    {dayLabel.format(new Date(entry.lastActivityUtc))}
                  </time>
                </a>
                <button
                  type="button"
                  className="icon-button conversation-delete"
                  disabled={sending}
                  aria-label={`Delete conversation: ${entry.preview}`}
                  title="Delete conversation"
                  onClick={() => openDelete({ kind: 'conversation', id: entry.conversationId, title: entry.preview })}
                >
                  <Trash2 size={15} />
                </button>
              </li>
            ))}
          </ul>
        ) : <p className="no-history">Your conversations will appear here.</p>}
      </nav>
      <div className="sidebar-footer">
        {conversations.length > 0 && (
          <button type="button" className="utility-button" disabled={sending} onClick={() => openDelete({ kind: 'all' })}>
            <Trash2 size={16} /> Delete all local data
          </button>
        )}
        <button type="button" className="utility-button" onClick={() => setSettingsOpen(true)}>
          <Settings2 size={17} /> Settings & privacy…
        </button>
      </div>
    </>
  );

  const currentTitle = conversations.find((entry) => entry.conversationId === conversationId)?.preview
    ?? messages.find((message) => message.role === 'user')?.content;
  const isReady = health.phase === 'ready' && health.health.config.primaryKeysConfigured;
  const showNotebook = messages.length === 0 && !loadingThread;
  const shortcut = /Mac|iPhone|iPad/i.test(navigator.userAgent) ? '⌘' : 'Ctrl';

  useEffect(() => {
    document.title = currentTitle ? `${currentTitle} · Minimi` : 'Minimi · Research notebook';
  }, [currentTitle]);

  return (
    <MotionConfig reducedMotion="user" transition={{ duration: reduceMotion ? 0 : 0.2, ease: [0.2, 0.65, 0.35, 1] }}>
      <LazyMotion features={domAnimation} strict>
        <div className="page">
          <a className="skip-link" href="#message-draft" onClick={(event) => {
            event.preventDefault();
            composerRef.current?.focus();
          }}>Skip to message</a>
          {!compact && (
            <aside className="sidebar">
              <Brand />
              {historyPanel}
            </aside>
          )}
          {compact && historyOpen && (
            <Modal label="Conversation history" className="drawer" onClose={() => setHistoryOpen(false)}>
              <div className="drawer-heading">
                <Brand />
                <button type="button" className="icon-button" aria-label="Close history" onClick={() => setHistoryOpen(false)}><X size={20} /></button>
              </div>
              {historyPanel}
            </Modal>
          )}

          <main className="workspace" data-empty={showNotebook}>
            <header className="chat-header">
              <div className="header-title">
                {compact && (
                  <button type="button" className="icon-button" onClick={() => setHistoryOpen(true)} aria-label="Open history" aria-expanded={historyOpen}>
                    <Menu size={21} />
                  </button>
                )}
                <h1 className="thread-title" title={currentTitle}>{currentTitle ?? 'New conversation'}</h1>
              </div>
              {compact && (
                <div className="header-actions">
                  <button type="button" className="icon-button" aria-label="New chat" title="New chat" disabled={sending} onClick={newConversation}><Plus size={21} /></button>
                  <button type="button" className="icon-button" aria-label="Settings and privacy" title="Settings and privacy" onClick={() => setSettingsOpen(true)}><Settings2 size={19} /></button>
                </div>
              )}
            </header>

            {health.phase === 'ready' && !health.health.config.primaryKeysConfigured && (
              <section className="notice" role="status">
                <CircleAlert size={16} />
                <span><strong>Connect your API keys.</strong> Missing {health.health.config.missingKeys.join(', ')}.</span>
                <button type="button" onClick={() => setSettingsOpen(true)}>Setup</button>
              </section>
            )}
            {health.phase === 'error' && (
              <section className="notice error-box" role="alert">
                <CircleAlert size={16} /> <span>Couldn’t connect to Minimi.</span>
                <button type="button" onClick={() => void refreshHealth()}>Reconnect</button>
              </section>
            )}

            <div className="chat-area">
              <div className="chat-window" ref={scrollRef} onScroll={(event) => {
                const viewport = event.currentTarget;
                const nearBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 72;
                followLatestRef.current = nearBottom;
                setScrolledUp(!nearBottom);
              }}>
                <div className={`thread ${messages.length === 0 ? 'empty-thread' : ''}`} ref={threadRef}>
                  {messages.length === 0 && (loadingThread ? (
                    <p className="loading-thread research-stage" role="status"><span className="activity-dot" /> Loading conversation…</p>
                  ) : (
                    <m.section className="welcome" aria-labelledby="notebook-title" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}>
                      <div className="notebook-intro">
                        <time className="notebook-date" dateTime={new Date().toISOString()}>
                          {notebookDate.format(new Date())}
                        </time>
                        <h2 id="notebook-title">Research<br /> notebook</h2>
                        <p>Search the web or revisit a question from your saved conversations.</p>
                      </div>
                      <div className="prompt-index">
                        <h3>Start with a question</h3>
                        <ul>
                          {PROMPTS.map(({ title, prompt }) => (
                            <li key={title}>
                              <m.button type="button" className="prompt-link" whileTap={reduceMotion ? undefined : { scale: 0.985 }}
                                onClick={() => {
                                  setDraft(prompt);
                                  setDraftError(false);
                                  composerRef.current?.focus();
                                }}
                              >
                                {title}<ArrowUpRight size={16} aria-hidden="true" />
                              </m.button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </m.section>
                  ))}
                  {messages.map((message, index) => (
                    <Message key={message.clientKey ?? message.id ?? index} message={message} streamStage={streamStage} />
                  ))}
                  {turnError !== null && turnError.code !== 'cancelled' && (
                    <m.div className="error-box turn-error" role="alert" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
                      <CircleAlert size={18} />
                      <div><strong>Couldn’t finish this reply.</strong><p>{turnError.message}</p></div>
                    </m.div>
                  )}
                </div>
              </div>
              <AnimatePresence>
                {scrolledUp && (
                  <m.button type="button" className="jump-button" onClick={() => jumpToLatest(true)}
                    initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }}
                  ><ArrowDown size={15} /> Jump to latest</m.button>
                )}
              </AnimatePresence>
            </div>

            <footer className="composer-area">
              <form className="composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
                <textarea
                  id="message-draft"
                  name="message"
                  value={draft}
                  aria-label="Message Minimi"
                  aria-describedby={draftError ? 'composer-error' : 'composer-hint'}
                  aria-invalid={draftError || undefined}
                  aria-keyshortcuts="Control+Enter Meta+Enter"
                  autoComplete="off"
                  placeholder="Ask a question…"
                  rows={1}
                  maxLength={8000}
                  ref={composerRef}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    if (draftError) setDraftError(false);
                  }}
                  onCompositionStart={() => { composingRef.current = true; }}
                  onCompositionEnd={() => { composingRef.current = false; }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !composingRef.current && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                />
                {sending ? (
                  <m.button type="button" className="send-button stop" aria-label="Stop" title="Stop" onClick={stop} whileTap={reduceMotion ? undefined : { scale: 0.94 }}>
                    <Square size={16} fill="currentColor" /><span>Stop</span>
                  </m.button>
                ) : (
                  <m.button type="submit" className="send-button" aria-label="Send" title="Send" whileTap={reduceMotion ? undefined : { scale: 0.94 }}>
                    <ArrowUp size={17} strokeWidth={2.1} /><span>Send</span>
                  </m.button>
                )}
              </form>
              <div className="composer-meta">
                <span className="keyboard-hint" id="composer-hint"><kbd>{shortcut} + Enter</kbd> to send</span>
                {draftError && <span className="composer-error" id="composer-error" role="alert">Enter a message to send.</span>}
                {draft.length >= 7500 && <span>{draft.length.toLocaleString()} / 8,000</span>}
              </div>
            </footer>
          </main>

          {settingsOpen && (
            <Modal label="Settings and privacy" onClose={() => setSettingsOpen(false)}>
              <div className="modal-header"><h2>Settings & privacy</h2><button type="button" className="icon-button" aria-label="Close settings" onClick={() => setSettingsOpen(false)}><X size={20} /></button></div>
              <p>Conversations and evidence are stored on this device. Minimi sends prompts, search queries, and relevant conversation context to its providers when needed.</p>
              <p className="privacy-links"><a href="https://aistudio.google.com/gemini-api/terms" target="_blank" rel="noreferrer">Gemini API terms</a> · <a href="https://tavily.com/privacy" target="_blank" rel="noreferrer">Tavily privacy policy</a></p>
              {health.phase === 'ready' && (
                <dl className="config-list">
                  <div><dt>Model</dt><dd>{health.health.config.geminiModel} · {health.health.config.keys.gemini ? 'Configured' : 'Key missing'}</dd></div>
                  <div><dt>Search</dt><dd>Tavily · {health.health.config.keys.tavily ? 'Configured' : 'Key missing'}</dd></div>
                  <div><dt>Fallback</dt><dd>{health.health.config.fallbackReady ? health.health.config.fallbackProvider : 'Off'}</dd></div>
                </dl>
              )}
              {!isReady && <p className="muted">Copy <code>.env.example</code> to <code>.env</code>, add your <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">Gemini</a> and <a href="https://app.tavily.com" target="_blank" rel="noreferrer">Tavily</a> keys, then restart Minimi.</p>}
              <button type="button" className="secondary-button" onClick={() => void refreshHealth()}>Refresh status</button>
            </Modal>
          )}

          {confirmDelete !== null && (
            <Modal label={confirmDelete.kind === 'all' ? 'Delete all local data' : 'Delete conversation'} onClose={() => { if (!deleteBusy) setConfirmDelete(null); }}>
              <div className="modal-header"><h2>{confirmDelete.kind === 'all' ? 'Delete all local data?' : 'Delete conversation?'}</h2></div>
              {confirmDelete.kind === 'conversation' && <p className="delete-subject">{confirmDelete.title}</p>}
              <p>{confirmDelete.kind === 'all'
                ? 'This permanently removes saved conversations and evidence from this device. Copies already sent to providers are unaffected.'
                : 'This permanently removes this conversation and its local sources. References to it from other conversations will become unavailable.'}</p>
              {deleteError !== null && <p className="error-box" role="alert">{deleteError}</p>}
              <div className="modal-actions">
                <button type="button" className="secondary-button" autoFocus disabled={deleteBusy} onClick={() => setConfirmDelete(null)}>Cancel</button>
                <button type="button" className="danger-button" disabled={deleteBusy || sending} onClick={() => void confirmDeletion()}>
                  {deleteBusy && <span className="activity-dot" aria-hidden="true" />}
                  {confirmDelete.kind === 'all' ? 'Confirm delete all local data' : 'Confirm delete conversation'}
                </button>
              </div>
            </Modal>
          )}
        </div>
      </LazyMotion>
    </MotionConfig>
  );
}
