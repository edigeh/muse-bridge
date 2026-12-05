// Correlates the assistant reply to one dispatched user message in a Hatch side chat.
// Real Hatch rows often leave reply_to_message_id and parent_message_id empty, so the
// tracker falls back to ordering: the first finished assistant row after the user row
// (by seq, else occurred_at_ms) and before the next user row.

const IN_PROGRESS = new Set(['pending', 'streaming', 'in_progress', 'running']);
const FAILED = new Set(['failed', 'interrupted', 'cancelled', 'canceled']);
const TERMINAL_EVENTS = new Set(['message.assistant', 'delta.message_done']);

// History stores message fields under payload; subscribe wraps the row in an event.
export function normalizeChatRow(row) {
  if (!row || typeof row !== 'object') return {};
  return {
    ...row,
    ...(row.payload && typeof row.payload === 'object' ? row.payload : {}),
    event_name: row.payload?.event_name ?? row.event_name ?? row.event,
  };
}

const toNumber = (value) => (value == null || value === '' ? NaN : Number(value));
const isUser = (row) => row.role === 'user' || row.event_name === 'message.user';
const hasAttachments = (row) =>
  Boolean(row.attachments?.length || row.files?.length || row.payload?.attachments?.length || row.payload?.files?.length);

export function createReplyTracker({ sessionId, messageId, sentAtMs } = {}) {
  if (!sessionId || !messageId) throw new Error('createReplyTracker requires sessionId and messageId');
  let user;
  let nextUser;
  let fallback;

  const inSession = (row) => !row.session_id || row.session_id === sessionId;

  const isAfter = (row, anchor) => {
    const rowSeq = toNumber(row.seq);
    const anchorSeq = toNumber(anchor?.seq);
    if (Number.isFinite(rowSeq) && Number.isFinite(anchorSeq)) return rowSeq > anchorSeq;
    return toNumber(row.occurred_at_ms) >= toNumber(anchor?.occurred_at_ms ?? sentAtMs);
  };

  const observeUser = (row) => {
    if (!inSession(row) || !isUser(row)) return;
    if (row.message_id === messageId) {
      user = row;
      return;
    }
    if ((user || sentAtMs != null) && isAfter(row, user) && (!nextUser || isAfter(nextUser, row))) nextUser = row;
  };

  const match = (row, source) => {
    if (!inSession(row) || row.state === 'DELETED' || isUser(row)) return null;
    const terminal = TERMINAL_EVENTS.has(row.event_name);
    if (row.role ? row.role !== 'assistant' : !terminal) return null;
    if (row.event_name?.startsWith('delta.') && !terminal) return null;

    const links = [row.reply_to_message_id, row.parent_message_id].filter(Boolean);
    const linked = links.includes(messageId);
    if (links.length && !linked) return null;
    if (!linked && (!isAfter(row, user) || (nextUser && isAfter(row, nextUser)))) return null;

    const status = row.payload?.status ?? row.status;
    if (IN_PROGRESS.has(status)) return null;
    const failed = FAILED.has(status);
    const result = { message: row, source, failed, linked };
    if (failed) return result;
    if (row.display_text_ready !== false && typeof row.display_text === 'string' && row.display_text.trim()) {
      return result;
    }
    // A file row can precede the text in both transports. Keep it only as a fallback.
    if (hasAttachments(row)) {
      fallback ??= result;
    } else if (linked && terminal && row.display_text_ready !== false && row.display_text == null) {
      return result;
    }
    return null;
  };

  return {
    observeRow(rawRow, source = 'subscribe') {
      const row = normalizeChatRow(rawRow);
      observeUser(row);
      return match(row, source);
    },

    scanHistory(chatEvents) {
      const rows = (Array.isArray(chatEvents) ? chatEvents : [])
        .filter(Boolean)
        .map(normalizeChatRow)
        .filter(inSession)
        .sort((a, b) =>
          (toNumber(a.seq) - toNumber(b.seq)) || (toNumber(a.occurred_at_ms) - toNumber(b.occurred_at_ms)) || 0);
      user = rows.find((row) => isUser(row) && row.message_id === messageId) ?? user;
      rows.filter(isUser).forEach(observeUser);
      let firstText = null;
      for (const row of rows) {
        const reply = match(row, 'history');
        if (reply?.linked) return reply;
        firstText ??= reply;
      }
      return firstText;
    },

    getFallback() {
      return fallback ?? null;
    },
  };
}
