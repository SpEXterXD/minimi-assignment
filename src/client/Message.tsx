import { lazy, Suspense, useEffect, useState } from 'react';
import { Check, ChevronDown, Copy, ExternalLink, Globe2, History, Notebook } from 'lucide-react';
import { AnimatePresence } from 'motion/react';
import * as m from 'motion/react-m';
import { isSafeUrl } from './link-safety.ts';
import type { Citation, ComparisonEntityResult, ComparisonResult, SourceSummary } from '../shared/chat-events.ts';

const FormattedAnswer = lazy(() => import('./FormattedAnswer.tsx'));

export interface ChatMessage {
  id: string | null;
  clientKey?: string;
  role: 'user' | 'assistant';
  content: string;
  status: 'complete' | 'streaming' | 'cancelled' | 'failed';
  citations: Citation[];
  unresolvedAliases: string[];
  sources: SourceSummary[];
  verification: 'checked' | 'unchecked' | 'explanation' | null;
  comparison: ComparisonResult | null;
  relatedHistory: Array<{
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
}

/** Product-language status line for the actual run phase (no fake timers). */
function stageLabel(stage: string, note: string | null): string {
  if (note !== null && note.length > 0) return note;
  switch (stage) {
    case 'planning':
      return 'Checking conversation history…';
    case 'searching':
      return 'Searching the web…';
    case 'synthesizing':
      return 'Putting the findings together…';
    default:
      return `${stage}…`;
  }
}

interface QualifierView {
  currency?: string | null;
  unit?: string | null;
  billingPeriod?: string | null;
  plan?: string | null;
  region?: string | null;
  promotion?: string | null;
}

function qualifierSummary(qualifier: unknown): string {
  if (qualifier === null || qualifier === undefined || typeof qualifier !== 'object') return '';
  const view = qualifier as QualifierView;
  return [view.currency, view.unit, view.billingPeriod, view.plan, view.region, view.promotion]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join(' / ');
}

function outcomeLabel(outcome: string): string {
  switch (outcome) {
    case 'changed-observation': return 'historical change observed';
    case 'same-observed-value': return 'same observed value';
    case 'needs-correction': return 'needs correction (not established here)';
    case 'not-comparable': return 'not comparable';
    default: return 'historical change unverified';
  }
}

type StreamStage = { stage: string; note: string | null };

function sourceDomain(url: string): string {
  return isSafeUrl(url) ? new URL(url).hostname.replace(/^www\./, '') : 'Blocked link';
}

function EvidenceSources({ message }: { message: ChatMessage }) {
  const live = message.sources.length > 0;
  const entries = live ? message.sources : message.citations;
  if (entries.length === 0) return null;
  return (
    <details className="sources" open={entries.length <= 3}>
      <summary>
        <Globe2 size={15} />
        {live ? 'Sources retrieved' : 'Cited sources'} <span className="source-count">{entries.length}</span>
        <ChevronDown className="details-arrow" size={15} />
      </summary>
      <ul className="source-list">
        {entries.map((source) => {
          const domain = sourceDomain(source.url);
          const title = 'title' in source && typeof source.title === 'string' && source.title.trim()
            ? source.title
            : domain;
          const unavailable = 'available' in source && source.available === false;
          return (
            <li key={source.alias} className="source-item">
              <span className="source-ref">{source.alias}</span>
              <div className="source-copy">
                {unavailable ? (
                  <span>Source unavailable (conversation deleted)</span>
                ) : isSafeUrl(source.url) ? (
                  <a href={source.url} target="_blank" rel="noreferrer noopener nofollow">
                    {title} <ExternalLink size={12} />
                  </a>
                ) : (
                  <span>{source.url} (unsupported link)</span>
                )}
                {!unavailable && isSafeUrl(source.url) && (title !== domain || 'retrievedAtUtc' in source) && (
                  <span className="source-meta">
                    {title !== domain && domain}
                    {'retrievedAtUtc' in source && <time dateTime={source.retrievedAtUtc}>{title !== domain && ' · '}{source.retrievedAtUtc.slice(0, 10)}</time>}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

export default function Message({ message, streamStage }: { message: ChatMessage; streamStage: StreamStage | null }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    if (copyState === 'idle') return;
    const timeout = window.setTimeout(() => setCopyState('idle'), 1800);
    return () => window.clearTimeout(timeout);
  }, [copyState]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };

  const user = message.role === 'user';
  const waiting = message.status === 'streaming' && message.content.length === 0 && message.comparison === null;
  const label = waiting ? (streamStage === null ? 'Preparing a reply…' : stageLabel(streamStage.stage, streamStage.note)) : null;
  return (
    <m.article className={`message message-${message.role}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}>
      {!user && <div className="assistant-avatar" aria-hidden="true"><Notebook size={17} strokeWidth={1.8} /></div>}
      <div className="message-body">
        <div className="message-role">{user ? 'You' : 'Minimi'}</div>
        <div className="message-content">
          {message.content.length > 0 && (
            user || message.status === 'streaming' ? (
              <div className="plain-message">{message.content}</div>
            ) : (
              <Suspense fallback={<div className="plain-message">{message.content}</div>}>
                <FormattedAnswer content={message.content} />
              </Suspense>
            )
          )}
          {waiting && (
            <div className="status-line research-stage" role="status">
              <span className="activity-dot" aria-hidden="true" />
              <AnimatePresence initial={false} mode="popLayout">
                <m.span key={label} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}>
                  {label}
                </m.span>
              </AnimatePresence>
            </div>
          )}
          {message.status === 'cancelled' && <p className="muted status-line">stopped — partial output kept</p>}
          {message.status === 'failed' && message.content.length > 0 && <p className="muted status-line">Incomplete response</p>}
          {message.verification === 'unchecked' && <p className="verification-label">Current evidence was not checked</p>}
          {message.verification === 'checked' && <p className="verification-label"><Globe2 size={14} /> Web search performed</p>}
          {message.comparison !== null && (
            <div className="comparison">
              <div className="sources-title">Validated comparison</div>
              <div className="table-scroll" tabIndex={0} aria-label="Pricing comparison table">
                <table className="comparison-table">
                <thead>
                  <tr>
                    <th>Entity</th>
                    <th>Earlier quote</th>
                    <th>Current observation</th>
                    <th>Outcome</th>
                    <th>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {message.comparison.entities.map((entity: ComparisonEntityResult) => (
                    <tr key={entity.name}>
                      <td>{entity.name}</td>
                      <td>
                        {entity.baseline.value ?? '—'}
                        {entity.baseline.source === 'stored-assertion' && <span className="muted"> (stored quote — not verified evidence)</span>}
                        {entity.baseline.source === 'archived-evidence' && entity.baseline.observedAtUtc !== null && (
                          <span className="muted"> (archived capture, observed {entity.baseline.observedAtUtc})</span>
                        )}
                        {qualifierSummary(entity.qualifiers === null ? null : entity.qualifiers.baseline).length > 0 && (
                          <span className="muted"> — {qualifierSummary(entity.qualifiers === null ? null : entity.qualifiers.baseline)}</span>
                        )}
                      </td>
                      <td>
                        {entity.current.value ?? '—'}
                        {qualifierSummary(entity.qualifiers === null ? null : entity.qualifiers.current).length > 0 && (
                          <span className="muted"> — {qualifierSummary(entity.qualifiers === null ? null : entity.qualifiers.current)}</span>
                        )}
                      </td>
                      <td>
                        {outcomeLabel(entity.outcome)}
                        {entity.deltaPercent !== null && <span className="muted"> ({entity.deltaPercent}%)</span>}
                        {entity.caveat !== null && <span className="muted"> — {entity.caveat}</span>}
                      </td>
                      <td>{entity.amounts !== null && entity.amounts.total !== null ? <>{entity.amounts.total} {entity.amounts.currency ?? ''}<br /><span className="muted">{entity.amounts.basis ?? ''}</span></> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
                </table>
              </div>
              <p className="muted comparison-note">Model notes (unverified): {message.comparison.coverageNotes}</p>
            </div>
          )}
          <EvidenceSources message={message} />
          {message.relatedHistory.length > 0 && (
            <details className="sources">
              <summary>
                <History size={15} /> Earlier conversation records <span className="source-count">{message.relatedHistory.length}</span>
                <ChevronDown className="details-arrow" size={15} />
              </summary>
              <ul className="source-list history-list">
                {message.relatedHistory.map((item) => (
                  <li key={`${item.ref}-${item.messageId}`} className="source-item">
                    <span className="source-ref">{item.ref}</span>
                    <div className="source-copy">
                      <span className="source-meta">{item.localDate} · {item.role === 'user' ? 'You' : 'Minimi'} · {item.status}</span>
                      <p>{item.available === false ? 'Original unavailable (deleted)' : item.content}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {message.unresolvedAliases.length > 0 && (
            <p className="muted">Unresolved citations: {message.unresolvedAliases.join(', ')}</p>
          )}
        </div>
        {!user && message.content.length > 0 && message.status !== 'streaming' && (
          <button type="button" className="icon-button copy-button" aria-label="Copy answer" title="Copy answer" onClick={() => void copy()}>
            {copyState === 'copied' ? <Check size={15} /> : <Copy size={15} />}
            <span role="status">{copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Could not copy' : ''}</span>
          </button>
        )}
      </div>
    </m.article>
  );
}
