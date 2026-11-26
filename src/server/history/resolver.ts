import type { AppDatabase } from '../db/database.ts';
import { DateTime } from 'luxon';
import {
  localDayWindow,
  parseDateReferences,
  resolveOmittedYear,
  weekdayCandidates,
  type ParsedDateReference,
} from './dates.ts';

/**
 * Scoped reference resolver (brief §9, Slice 4; corrected per both Slice 4
 * reviews). Application code only — no memory tool, no extractor model call.
 *
 * - Every query is scoped to the server-owned owner, and the ACTIVE message is
 *   excluded at the shared registration boundary and everywhere expansion
 *   touches: the follow-up can never retrieve itself. The active message may
 *   still act as a chronological BOUNDARY for legacy adjacency.
 * - Lexical matches outside requested date windows are not promoted to
 *   resolved history.
 * - Audit clauses ("… still correct today?") carry verification TIME; date
 *   phrases are classified by the retrieval/audit SUB-CLAUSE they belong to,
 *   so coordinated sentences keep their retrieval target.
 * - Answers associate through the run linkage (assistant metadata runId →
 *   run → user message) where available; a run with no linked answer leaves
 *   the question unanswered; legacy adjacency is bounded by the next user
 *   turn and never borrows an assistant with a known different runId.
 * - Full original content is preserved at the retrieval layer; truncation
 *   happens explicitly at assembly.
 */

export type RecordStatus = 'complete' | 'partial' | 'failed' | 'cancelled';
export type RecordOrigin = 'date' | 'topic' | 'adjacent';

export interface HistoryRecord {
  ref: string;
  messageId: string;
  conversationId: string;
  role: 'user' | 'assistant';
  /** Full original content — no silent clipping at the retrieval layer. */
  content: string;
  createdAtUtc: string;
  localDate: string;
  status: RecordStatus;
  origin: RecordOrigin;
  /** How the record (or its answer) is associated: real linkage vs legacy. */
  association: 'run-linked' | 'legacy-adjacent' | 'direct';
  /** Present only when a RUN LINKAGE justifies the label. */
  runState?: string | null;
  /**
   * Bounded archived captures linked to this record's own run (owner-checked;
   * synthesis-context exposure, corrective finding 1). Each carries its own
   * source id and authenticated retrieval time.
   */
  archivedEvidence?: ReadonlyArray<{
    /** Public capture reference exactly as displayed, e.g. "H2·A1". */
    captureRef: string;
    sourceId: string;
    retrievedAtUtc: string | null;
    excerpt: string;
  }>;
}

export interface DateWindow {
  label: string;
  localDate: string;
  startUtc: string;
  endUtc: string;
  basis: ParsedDateReference['basis'];
}

export interface Clarification {
  question: string;
  options: Array<{ dateLocal: string; messageIds: string[] }>;
}

export interface ReferenceResolution {
  requested: boolean;
  status: 'none' | 'resolved' | 'ambiguous' | 'missing';
  windows: DateWindow[];
  /** Pre-selection matches (date windows ∪ in-window topic candidates). */
  candidates: HistoryRecord[];
  /** Full candidate set handed to assembly (which may exclude by budget). */
  selected: HistoryRecord[];
  coverage: {
    dateQuestionTotal: number;
    dateQuestionReturned: number;
    topicCandidates: number;
  };
  clarification: Clarification | null;
}

/** Conservative phrase for "this follow-up refers to earlier history". */
const REFERENCE_MARKER =
  /\b((?:i|we)\s+(?:asked(?:\s+you)?|shortlisted)|did\s+(?:i|we)\s+(?:ask|say|shortlist|choose|settle\s+on|decide)|last\s+time\s+(?:i|we|you)\b|(?:earlier|previous)\s+(?:question|answer|chat|conversation|shortlist)|(?:that|your)\s+answer|my\s+question|our\s+(?:shortlist|plan|list)|the\s+shortlist)\b/i;

/**
 * Audit sub-clauses ask whether a previous answer still holds; their dates are
 * verification TIME, not target-history dates. Classified at SUB-CLAUSE level
 * so a coordinated sentence ("What did I ask on 3 November, and is your answer
 * still correct today?") keeps its retrieval target.
 */
const AUDIT_CLAUSE =
  /\b(is\s+(your|the|it)\s+(answer\s+)?still|still\s+(correct|valid|accurate|true|work)|has\b[^.]*\bchanged|changed?\s+since|since\s+then|pricing\s+changed)\b/i;

/** Words that never carry topical weight in this heuristic. */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'on', 'in', 'at', 'for', 'of', 'to', 'is', 'are', 'was',
  'were', 'be', 'been', 'did', 'has', 'have', 'had', 'any', 'them', 'they', 'that', 'this', 'those',
  'these', 'since', 'then', 'still', 'correct', 'today', 'now', 'asked', 'ask', 'you', 'your',
  'what', 'when', 'which', 'who', 'how', 'there', 'with', 'about', 'from', 'our', 'my', 'me', 'we',
  'i', 'it', 'its', 'big', 'some', 'into', 'over', 'after', 'before', 'monday', 'tuesday',
  'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'january', 'february', 'march', 'april',
  'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december', 'last', 'week',
]);

const MAX_TOPIC_TERMS = 8;
const MAX_TOPIC_CANDIDATES = 8;

export function extractTopicTerms(message: string): string[] {
  const withoutDates = message
    .replace(/"[^"]*"/g, ' ')
    .replace(/'[^']*'/g, ' ')
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ');
  const terms: string[] = [];
  for (const raw of withoutDates.toLowerCase().split(/[^a-z0-9-]+/)) {
    const term = raw.trim();
    if (term.length < 3 || STOPWORDS.has(term)) continue;
    if (terms.includes(term)) continue;
    terms.push(term);
    if (terms.length >= MAX_TOPIC_TERMS) break;
  }
  return terms;
}

/** OR-joined quoted FTS expression; null when no usable terms exist. */
function topicFtsExpression(terms: readonly string[]): string | null {
  const usable = terms
    .map((term) => term.replaceAll('"', '').trim())
    .filter((term) => term.length > 0);
  if (usable.length === 0) return null;
  return usable.map((term) => `"${term}"`).join(' OR ');
}

interface TextSpan {
  text: string;
  start: number;
  end: number;
}

/** Sentences with offsets. */
function splitSentences(message: string): TextSpan[] {
  const spans: TextSpan[] = [];
  for (const match of message.matchAll(/[^.!?\n]+[.!?\n]*/g)) {
    if (match[0].trim().length === 0) continue;
    spans.push({ text: match[0], start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  return spans.length > 0 ? spans : [{ text: message, start: 0, end: message.length }];
}

/** Sub-clauses inside one sentence, split on coordinated conjunctions/semicolons. */
function splitSubClauses(sentence: TextSpan, fullMessage: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const pattern = /,\s+(?:and|or)\b|;/gi;
  const boundaries: number[] = [sentence.start];
  for (const match of sentence.text.matchAll(pattern)) {
    boundaries.push(sentence.start + (match.index ?? 0) + match[0].length);
  }
  boundaries.push(sentence.end);
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    const start = boundaries[index] ?? sentence.start;
    const end = boundaries[index + 1] ?? sentence.end;
    if (fullMessage.slice(start, end).trim().length > 0) {
      spans.push({ text: fullMessage.slice(start, end), start, end });
    }
  }
  return spans;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant';
  content: string;
  created_at_utc: string;
  timezone: string;
  status: string;
  rowid: number;
}

const MESSAGE_COLUMNS = 'id, conversation_id, role, content, created_at_utc, timezone, status, rowid';

function mapRecordStatus(messageStatus: string, runState: string | null): RecordStatus {
  if (messageStatus === 'pending') return 'partial';
  if (messageStatus === 'cancelled') return 'cancelled';
  if (messageStatus === 'failed') return 'failed';
  if (messageStatus === 'complete') {
    return runState === 'failed' || runState === 'cancelled' ? (runState as RecordStatus) : 'complete';
  }
  return 'partial';
}

export function resolveReferences(input: {
  db: AppDatabase;
  ownerId: string;
  conversationId: string;
  message: string;
  now: DateTime;
  timezone: string;
  /** The active message (and anything else) that must never be retrieved. */
  excludeMessageIds?: string[];
}): ReferenceResolution {
  const { db, ownerId, conversationId, message, now, timezone } = input;
  const exclude = input.excludeMessageIds ?? [];
  const excludedSet = new Set(exclude);
  const cleanedMessage = message.replace(/"[^"]*"/g, ' ').replace(/'[^']*'/g, ' ');
  const requested = REFERENCE_MARKER.test(cleanedMessage);
  const dateRefs = parseDateReferences(message, now, timezone);

  // Date references are classified by the SUB-CLAUSE they belong to: audit
  // sub-clauses carry verification time; retrieval sub-clauses are targets.
  const subClauses: TextSpan[] = splitSentences(message).flatMap((sentence) =>
    splitSubClauses(sentence, message),
  );
  const isAuditOffset = (offset: number): boolean =>
    subClauses.some((span) => offset >= span.start && offset < span.end && AUDIT_CLAUSE.test(span.text));
  const references: ParsedDateReference[] = dateRefs.filter(
    (reference) => !isAuditOffset(reference.index),
  );
  const requestedRef = requested;

  const empty: ReferenceResolution = {
    requested: requestedRef,
    status: requestedRef ? 'missing' : 'none',
    windows: [],
    candidates: [],
    selected: [],
    coverage: { dateQuestionTotal: 0, dateQuestionReturned: 0, topicCandidates: 0 },
    clarification: null,
  };
  if (!requestedRef) return empty;

  const topicTerms = extractTopicTerms(message);
  const windows: DateWindow[] = [];
  const candidatesById = new Map<string, HistoryRecord>();
  let nextRef = 1;
  const nextRefId = (): string => `H${nextRef++}`;
  let dateQuestionTotal = 0;

  const excludePlaceholders = exclude.length > 0 ? ` AND id NOT IN (${exclude.map(() => '?').join(', ')})` : '';
  const excludeParams = [...exclude];

  const findRunByUserMessage = (userMessageId: string): { id: string; state: string } | null => {
    const run = db.get<{ id: string; state: string }>(
      'SELECT id, state FROM runs WHERE user_message_id = ? AND owner_id = ? ORDER BY created_at_utc DESC LIMIT 1',
      [userMessageId, ownerId],
    );
    return run ?? null;
  };

  /**
   * Shared answer-association rules (review finding C): prefer the real run
   * linkage; when the question's run exists but has no linked answer, the
   * question stays UNANSWERED (never borrow a later answer or another run's
   * status); when no run exists, legacy adjacency is bounded by the next user
   * turn — which the excluded active message may still form.
   */
  const associateAnswer = (
    questionRow: MessageRow,
  ): { row: MessageRow; association: HistoryRecord['association']; runState: string | null } | null => {
    const run = findRunByUserMessage(questionRow.id);
    if (run !== null) {
      const linked = db.get<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages
         WHERE owner_id = ? AND conversation_id = ? AND role = 'assistant'
           AND json_extract(metadata_json, '$.runId') = ?
         ORDER BY rowid LIMIT 1`,
        [ownerId, questionRow.conversation_id, run.id],
      );
      if (linked !== undefined && !excludedSet.has(linked.id)) {
        return { row: linked, association: 'run-linked', runState: run.state };
      }
      // The run exists but produced no stored linked answer: unanswered.
      return null;
    }
    const nextUser = db.get<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM messages
       WHERE owner_id = ? AND conversation_id = ? AND role = 'user' AND rowid > ?
       ORDER BY rowid LIMIT 1`,
      [ownerId, questionRow.conversation_id, questionRow.rowid],
    );
    const legacy =
      nextUser === undefined
        ? db.get<MessageRow>(
            `SELECT ${MESSAGE_COLUMNS} FROM messages
             WHERE owner_id = ? AND conversation_id = ? AND role = 'assistant' AND rowid > ?
             ORDER BY rowid LIMIT 1`,
            [ownerId, questionRow.conversation_id, questionRow.rowid],
          )
        : db.get<MessageRow>(
            `SELECT ${MESSAGE_COLUMNS} FROM messages
             WHERE owner_id = ? AND conversation_id = ? AND role = 'assistant' AND rowid > ? AND rowid < ?
             ORDER BY rowid LIMIT 1`,
            [ownerId, questionRow.conversation_id, questionRow.rowid, nextUser.rowid],
          );
    if (legacy !== undefined && !excludedSet.has(legacy.id)) {
      // A stored runId on the candidate answer is REAL linkage: when it points
      // to another question, adjacency is vetoed — this answer is not ours
      // (review finding 3, second corrective pass).
      const legacyRunId = db.get<{ runId: string | null }>(
        "SELECT json_extract(metadata_json, '$.runId') AS runId FROM messages WHERE id = ? AND owner_id = ?",
        [legacy.id, ownerId],
      )?.runId;
      if (legacyRunId !== null && legacyRunId !== undefined) {
        const legacyRun = db.get<{ user_message_id: string }>(
          'SELECT user_message_id FROM runs WHERE id = ? AND owner_id = ?',
          [legacyRunId, ownerId],
        ) ?? null;
        if (legacyRun !== null && legacyRun.user_message_id !== questionRow.id) {
          return null; // known different association vetoes adjacency
        }
      }
      return { row: legacy, association: 'legacy-adjacent', runState: null };
    }
    return null;
  };

  const register = (
    row: MessageRow,
    origin: RecordOrigin,
    association: HistoryRecord['association'],
    runState: string | null,
  ): void => {
    // Shared exclusion boundary (review finding B): the active message and any
    // other excluded id can never enter candidates, selected or metadata.
    if (excludedSet.has(row.id)) return;
    const existing = candidatesById.get(row.id);
    if (existing !== undefined) {
      // Preserve real provenance: adjacency only upgrades a topic-only match
      // whose association is not already run-linked.
      if (origin === 'adjacent' && existing.origin === 'topic' && existing.association !== 'run-linked') {
        existing.origin = 'adjacent';
      }
      return;
    }
    candidatesById.set(row.id, {
      ref: nextRefId(),
      messageId: row.id,
      conversationId: row.conversation_id,
      role: row.role,
      content: row.content,
      createdAtUtc: row.created_at_utc,
      localDate: DateTime.fromISO(row.created_at_utc, { zone: timezone }).toISODate() ?? row.created_at_utc.slice(0, 10),
      status: mapRecordStatus(row.status, association === 'run-linked' ? runState : null),
      origin,
      association,
      ...(association === 'run-linked' ? { runState } : {}),
    });
  };

  // Date windows: explicit dates (with the omitted-year default), weekday
  // candidates, and relative phrases. Audit-sub-clause dates are excluded.
  for (const reference of references) {
    let localDates: string[] = [];
    let labelSuffix = '';
    if (reference.basis === 'weekday-phrase') {
      localDates = weekdayCandidates(reference.localDate, timezone, now);
    } else if (reference.basis === 'explicit-date' && !reference.hasExplicitYear) {
      const [, month, day] = reference.localDate.split('-').map((part) => Number(part));
      const resolved = resolveOmittedYear(month ?? 1, day ?? 1, timezone, now);
      localDates = [resolved.localDate];
      labelSuffix = ` (year defaulted to ${resolved.yearChosen})`;
    } else {
      localDates = [reference.localDate];
    }
    for (const localDate of localDates) {
      if (localDate === '') continue;
      const window = localDayWindow(localDate, timezone);
      const rows = db.all<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS}
         FROM messages
         WHERE owner_id = ? AND role = 'user' AND status IN ('complete', 'failed', 'cancelled', 'pending')
           AND created_at_utc >= ? AND created_at_utc < ?${excludePlaceholders}
         ORDER BY created_at_utc, rowid`,
        [ownerId, window.startUtc, window.endUtc, ...excludeParams],
      );
      windows.push({
        label: `${localDate} (${timezone})${labelSuffix} = UTC ${window.startUtc} .. ${window.endUtc} (exclusive end)`,
        localDate,
        startUtc: window.startUtc,
        endUtc: window.endUtc,
        basis: reference.basis,
      });
      // Complete owner-scoped set for the requested local day.
      dateQuestionTotal += rows.length;
      for (const row of rows) {
        const answerAssociation = associateAnswer(row);
        register(row, 'date', 'direct', null);
        if (answerAssociation !== null) {
          register(answerAssociation.row, 'adjacent', answerAssociation.association, answerAssociation.runState);
        }
      }
    }
  }

  // Conservative topic/FTS candidates. They COMPLEMENT date windows: when
  // windows exist, a lexical hit outside every window is not an episode match
  // and is dropped (finding 1); with no windows (pure "last time" references)
  // FTS provides the episode search.
  const explicitDatePresent = references.some((reference) => reference.basis === 'explicit-date');
  const expression = explicitDatePresent ? null : topicFtsExpression(topicTerms);
  let topicCandidates = 0;
  if (expression !== null) {
    const rows = db.all<MessageRow>(
      `SELECT m.id, m.conversation_id, m.role, m.content, m.created_at_utc, m.timezone, m.status, m.rowid
       FROM messages_fts AS fts
       JOIN messages AS m ON m.rowid = fts.rowid
       WHERE messages_fts MATCH ? AND m.owner_id = ? AND m.role IN ('user', 'assistant')${excludePlaceholders.replace(/AND id NOT IN/g, 'AND m.id NOT IN')}
       ORDER BY rank
       LIMIT ${MAX_TOPIC_CANDIDATES}`,
      [expression, ownerId, ...excludeParams],
    );
    const inWindow = (row: MessageRow): boolean =>
      windows.length === 0 ||
      windows.some((window) => row.created_at_utc >= window.startUtc && row.created_at_utc < window.endUtc);
    const relevant = rows.filter(inWindow);
    topicCandidates = relevant.length;
    for (const row of relevant) {
      if (row.role === 'user') {
        const answerAssociation = associateAnswer(row);
        register(row, 'topic', 'direct', null);
        if (answerAssociation !== null) {
          register(answerAssociation.row, 'adjacent', answerAssociation.association, answerAssociation.runState);
        }
      } else {
        register(row, 'topic', 'direct', null);
      }
    }
  }

  // An undated "is your answer still correct?" refers to the latest complete
  // answer in this thread when the user did not name a separate episode.
  if (references.length === 0 && /\b(?:your|that)\s+answer\s+(?:still|remain)/i.test(message)) {
    const latestAnswer = db.get<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages
       WHERE owner_id = ? AND conversation_id = ? AND role = 'assistant' AND status = 'complete'${excludePlaceholders}
       ORDER BY created_at_utc DESC, rowid DESC LIMIT 1`,
      [ownerId, conversationId, ...excludeParams],
    );
    if (latestAnswer !== undefined) {
      candidatesById.clear();
      register(latestAnswer, 'topic', 'direct', null);
    }
  }

  // Episode expansion for remaining candidates (adjacent answers/questions
  // via the shared association rules, plus the immediate next user turn for
  // corrections/revisions — excluded at the registration boundary).
  const expanded: Array<{ row: MessageRow; origin: RecordOrigin; association: HistoryRecord['association']; runState: string | null }> = [];
  for (const candidate of [...candidatesById.values()]) {
    if (candidate.origin === 'adjacent') continue;
    const base = db.get<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ? AND owner_id = ?`,
      [candidate.messageId, ownerId],
    );
    if (base === undefined) continue;
    if (base.role === 'user') {
      const answerAssociation = associateAnswer(base);
      if (answerAssociation !== null) {
        expanded.push({ row: answerAssociation.row, origin: 'adjacent', association: answerAssociation.association, runState: answerAssociation.runState });
      }
      if (!explicitDatePresent) {
        // The immediate next user turn (a correction or shortlist revision)
        // is part of the episode for weekday/topic recovery; its answer uses
        // the SAME shared association rules (review finding C).
        const nextUser = db.get<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM messages
           WHERE owner_id = ? AND conversation_id = ? AND role = 'user' AND rowid > ?
           ORDER BY rowid LIMIT 1`,
          [ownerId, base.conversation_id, base.rowid],
        );
        if (nextUser !== undefined) {
          const nextRun = findRunByUserMessage(nextUser.id);
          expanded.push({
            row: nextUser,
            origin: 'adjacent',
            association: nextRun !== null ? 'run-linked' : 'direct',
            runState: nextRun?.state ?? null,
          });
          const nextAnswer = associateAnswer(nextUser);
          if (nextAnswer !== null) {
            expanded.push({ row: nextAnswer.row, origin: 'adjacent', association: nextAnswer.association, runState: nextAnswer.runState });
          }
        }
      }
    } else {
      // Assistant record: recover its question via run linkage where possible.
      const assistantRunId = db.get<{ runId: string | null }>(
        "SELECT json_extract(metadata_json, '$.runId') AS runId FROM messages WHERE id = ? AND owner_id = ?",
        [base.id, ownerId],
      )?.runId;
      let question: MessageRow | undefined;
      let questionAssociation: HistoryRecord['association'] = 'legacy-adjacent';
      let questionRunState: string | null = null;
      if (assistantRunId !== null && assistantRunId !== undefined) {
        const run = db.get<{ user_message_id: string; state: string }>(
          'SELECT user_message_id, state FROM runs WHERE id = ? AND owner_id = ?',
          [assistantRunId, ownerId],
        ) ?? null;
        if (run !== null) {
          question = db.get<MessageRow>(
            `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ? AND owner_id = ?`,
            [run.user_message_id, ownerId],
          );
          if (question !== undefined) {
            questionAssociation = 'run-linked';
            questionRunState = run.state;
          }
        }
      }
      if (question === undefined) {
        question = db.get<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM messages
           WHERE owner_id = ? AND conversation_id = ? AND role = 'user' AND rowid < ?
           ORDER BY rowid DESC LIMIT 1`,
          [ownerId, base.conversation_id, base.rowid],
        );
      }
      if (question !== undefined) {
        expanded.push({ row: question, origin: 'adjacent', association: questionAssociation, runState: questionRunState });
      }
    }
  }
  for (const entry of expanded) {
    register(entry.row, entry.origin, entry.association, entry.runState);
  }

  let effectiveCandidates = [...candidatesById.values()].sort((a, b) =>
    a.createdAtUtc === b.createdAtUtc
      ? a.ref.localeCompare(b.ref, undefined, { numeric: true })
      : a.createdAtUtc.localeCompare(b.createdAtUtc),
  );

  // Weekday disambiguation: several weekday windows compete only when more
  // than one holds TOPIC-relevant history. When one window fits, records from
  // the unrelated windows drop out of the episode.
  const weekdayWindows = windows.filter((window) => window.basis === 'weekday-phrase');
  const topicRelevantCount = (localDate: string): number =>
    effectiveCandidates.filter(
      (candidate) =>
        candidate.localDate === localDate &&
        (topicTerms.length === 0 ||
          topicTerms.some((term) => candidate.content.toLowerCase().includes(term))),
    ).length;
  const matchedWeekdayWindows = weekdayWindows.filter(
    (window) => topicRelevantCount(window.localDate) > 0,
  );
  let clarification: Clarification | null = null;
  let status: ReferenceResolution['status'];
  if (effectiveCandidates.length === 0) {
    status = 'missing';
  } else if (weekdayWindows.length > 1 && matchedWeekdayWindows.length > 1 && topicTerms.length > 0) {
    status = 'ambiguous';
    clarification = {
      question:
        'You referenced a past conversation by weekday, and I found plausible episodes on more than one date. Which date did you mean?',
      options: matchedWeekdayWindows.map((window) => ({
        dateLocal: window.localDate,
        messageIds: effectiveCandidates
          .filter((candidate) => candidate.localDate === window.localDate)
          .map((candidate) => candidate.messageId),
      })),
    };
  } else {
    status = 'resolved';
    if (weekdayWindows.length > 1 && matchedWeekdayWindows.length === 1) {
      const keepDates = new Set(matchedWeekdayWindows.map((window) => window.localDate));
      effectiveCandidates = effectiveCandidates.filter(
        (candidate) => keepDates.has(candidate.localDate) || candidate.origin !== 'date',
      );
    }
  }

  return {
    requested: true,
    status,
    windows,
    candidates: effectiveCandidates,
    selected: effectiveCandidates,
    coverage: { dateQuestionTotal, dateQuestionReturned: dateQuestionTotal, topicCandidates },
    clarification,
  };
}
