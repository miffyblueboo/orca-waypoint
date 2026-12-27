import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { activeDispatches } from './workflow-state.mjs';
import { lastReply } from './summarize.mjs';

export const defaultDb = join(homedir(), 'Library', 'Application Support', 'Orca');
export const defaultActive = join(homedir(), '.local', 'state', 'orca-workflows', 'active');
const dispatchColumns = `
  SELECT d.id, d.rowid AS sequence, d.creator_dispatch_id AS parentId,
         d.creator_orca_session_id AS creator, d.assignee_orca_session_id AS session,
         d.status, d.dispatched_at AS start, d.created_at AS created,
         d.completed_at AS end, coalesce(d.last_failure, d.termination_reason) AS reason,
         coalesce(t.task_title, t.display_name) AS title, t.run_id AS orcaRunId, t.spec
    FROM dispatch_contexts d LEFT JOIN tasks t ON t.id = d.task_id
   WHERE `;

export function parseJson(contents) {
  try {
    return JSON.parse(contents);
  } catch {
    return null;
  }
}

function readActive(directory) {
  const states = [];
  const invalid = [];
  let names;
  try {
    names = readdirSync(directory);
  } catch (error) {
    return { states, invalid, unavailable: error.code !== 'ENOENT' };
  }
  for (const name of names.filter(activeFilename)) {
    const id = name.slice(0, -5);
    let state;
    try {
      state = parseJson(readFileSync(join(directory, name), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
    }
    if (state?.id === id && typeof state.captain === 'string' && typeof state.step === 'string') {
      states.push(state);
    } else {
      invalid.push(id);
    }
  }
  return { states, invalid, unavailable: false };
}

const bare = id => typeof id === 'string' ? id.replace(/^orca_session_id:/, '') : null;
export const isSessionId = value => typeof value === 'string' &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const activeFilename = name => /^[a-f0-9]{32}\.json$/.test(name);

function dbError(error, label) {
  if (error.code === 'ENOENT') return `${label}不存在。`;
  if (/no such (table|column)/i.test(error.message)) return `${label}表结构不符。`;
  return `${label}打不开或暂时无法读取。`;
}

function discoverIds(prefix, states, orchestration, records) {
  const query = field => orchestration.prepare(`
    SELECT DISTINCT ${field} AS id FROM dispatch_contexts WHERE ${field} GLOB ? LIMIT 2
  `).all(prefix + '*');
  const ids = new Set([
    ...query('creator_orca_session_id').map(row => row.id),
    ...query('assignee_orca_session_id').map(row => row.id),
    ...(records?.prepare('SELECT session_id AS id FROM agent_session_records WHERE session_id GLOB ? LIMIT 2')
      .all(prefix + '*') ?? []).map(row => row.id),
  ]);
  for (const state of states) {
    for (const id of [state.captain, ...activeDispatches(state).map(item => item.session)]) {
      const session = bare(id);
      if (session?.startsWith(prefix)) ids.add(session);
    }
  }
  return [...ids];
}

function readGraph(db, requested, states) {
  const incoming = db.prepare(dispatchColumns + 'd.assignee_orca_session_id = ?');
  const outgoing = db.prepare(dispatchColumns + 'd.creator_orca_session_id = ?');
  const normalize = ({ spec, ...row }) => ({
    ...row,
    runId: spec?.match(/(?:^|\/)runs\/([a-f0-9]{32})(?=$|[\s/"'\x60])/i)?.[1]?.toLowerCase() ?? null,
  });
  const rows = new Map();
  const ancestors = new Set([requested]);

  for (const state of states) {
    if (activeDispatches(state).some(item => bare(item.session) === requested)) {
      ancestors.add(bare(state.captain));
    }
  }
  for (const id of ancestors) {
    for (const row of incoming.all(id)) {
      if (row.creator === row.session) continue;
      rows.set(row.id, normalize(row));
      if (row.creator) ancestors.add(row.creator);
    }
  }

  const sessions = new Set(ancestors);
  const captains = new Set(ancestors);
  for (const id of sessions) {
    for (const row of outgoing.all(id)) {
      if (row.creator === row.session) continue;
      rows.set(row.id, normalize(row));
      if (row.session) sessions.add(row.session);
    }
    for (const state of states) {
      if (bare(state.captain) === id && captains.has(id)) {
        for (const item of activeDispatches(state)) {
          if (bare(item.session)) sessions.add(bare(item.session));
        }
      }
    }
  }

  // A later dispatch can belong to another tree and still end this chat's reply window.
  const boundaries = [];
  for (const session of sessions) {
    for (const row of incoming.all(session)) {
      if (row.start && row.creator !== session) boundaries.push({ id: row.id, sequence: row.sequence, session, start: row.start });
    }
  }
  return { dispatches: [...rows.values()], sessions, boundaries };
}

function replyRows(rows) {
  return rows.flatMap(row => {
    const payload = parseJson(row.payload_json);
    const blocks = payload?.body?.blocks;
    if (!Array.isArray(blocks)) return [];
    const text = blocks.map(block => typeof block?.text === 'string' ? block.text : '').filter(Boolean).join('\n\n');
    return text.trim() ? [{ at: payload.observedAt, text }] : [];
  });
}

const assistantMessages = `
  FROM journal_items WHERE session_id = ? AND message_role = 'assistant' AND hidden = 0 AND root = 1`;
const messageOrder = 'ORDER BY sequence, sequence_index, ordinal';

function readChats(db, sessions, includeReplies) {
  const record = db.prepare('SELECT record_json FROM agent_session_records WHERE session_id = ?');
  const messages = includeReplies ? db.prepare(`SELECT payload_json ${assistantMessages} ${messageOrder}`) : null;
  const chats = {};
  const locations = {};
  const replies = {};
  let degraded = false;
  for (const id of sessions) {
    const row = record.get(id);
    const data = row && parseJson(row.record_json);
    if (data) {
      chats[id] = {
        name: data.conversationName || data.providerConversationTitle,
        provider: data.provider,
        model: data.options?.model,
      };
      if (data.location?.workspaceId) locations[id] = data.location;
    } else {
      degraded = true;
    }
    if (messages) replies[id] = replyRows(messages.all(id));
  }
  return { chats, replies, locations, degraded };
}

export function readOrcaReply(window, dbDirectory = defaultDb) {
  const records = open(join(dbDirectory, 'agent-session-domain.db'), '对话数据库');
  if (!records.db) return records;
  try {
    // The session id uses SQLite's assistant index. Filter its timestamps in
    // SQLite so replies outside this dispatch are never sent to the worker.
    const millis = `CASE json_type(payload_json, '$.observedAt')
      WHEN 'integer' THEN CASE
        WHEN abs(json_extract(payload_json, '$.observedAt')) < 1e11
        THEN json_extract(payload_json, '$.observedAt') * 1000
        ELSE json_extract(payload_json, '$.observedAt') END
      WHEN 'real' THEN CASE
        WHEN abs(json_extract(payload_json, '$.observedAt')) < 1e11
        THEN json_extract(payload_json, '$.observedAt') * 1000
        ELSE json_extract(payload_json, '$.observedAt') END
      WHEN 'text' THEN round(unixepoch(json_extract(payload_json, '$.observedAt'), 'subsec') * 1000)
      END`;
    const query = records.db.prepare(`
      SELECT payload_json FROM (
        SELECT payload_json, sequence, sequence_index, ordinal,
          CASE WHEN json_valid(payload_json) THEN ${millis} END AS observed
        ${assistantMessages}
      ) WHERE observed >= ? AND observed < ? ${messageOrder}
    `);
    const replies = replyRows(query.all(window.session, window.start, Number.isFinite(window.until) ? window.until : Number.MAX_SAFE_INTEGER));
    return { text: lastReply(replies, window) };
  } catch (error) {
    return { error: dbError(error, '对话数据库') };
  } finally {
    records.db.close();
  }
}

function fileStamp(filename) {
  try {
    const info = statSync(filename, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    return error.code ?? 'stat';
  }
}

export function orcaDataStamp({ dbDirectory = defaultDb, activeDirectory = defaultActive } = {}) {
  const files = ['orchestration.db', 'agent-session-domain.db'].flatMap(name => [
    fileStamp(join(dbDirectory, name)), fileStamp(join(dbDirectory, name + '-wal')),
  ]);
  let active;
  try {
    active = readdirSync(activeDirectory).filter(activeFilename).sort()
      .map(name => [name, fileStamp(join(activeDirectory, name))]);
  } catch (error) {
    active = error.code ?? 'readdir';
  }
  return JSON.stringify([files, active]);
}

export function open(filename, label) {
  try {
    return { db: new DatabaseSync(filename, { readOnly: true }) };
  } catch (error) {
    // SQLite can report a generic open error even when the file is missing.
    try {
      statSync(filename);
    } catch (fileError) {
      if (fileError.code === 'ENOENT') return { error: dbError(fileError, label) };
    }
    return { error: dbError(error, label) };
  }
}

export function readOrca(input, { dbDirectory = defaultDb, activeDirectory = defaultActive, includeReplies = true } = {}) {
  const prefix = bare(input)?.trim().toLowerCase();
  if (!prefix || !/^[a-f0-9-]+$/.test(prefix)) return { error: '请输入 Orca 对话编号或编号开头。' };

  const orchestrationLabel = '派工数据库';
  const recordsLabel = '对话数据库';
  const orchestration = open(join(dbDirectory, 'orchestration.db'), orchestrationLabel);
  if (orchestration.error) return orchestration;
  const records = open(join(dbDirectory, 'agent-session-domain.db'), recordsLabel);
  const warnings = records.error ? [records.error] : [];
  const active = readActive(activeDirectory);
  if (active.unavailable) warnings.push('当前流程状态目录无法读取，按派工记录显示。');

  try {
    let requested = prefix;
    if (!isSessionId(prefix)) {
      let ids;
      try {
        ids = discoverIds(prefix, active.states, orchestration.db, records.db);
      } catch (error) {
        ids = discoverIds(prefix, active.states, orchestration.db);
        warnings.push(dbError(error, recordsLabel));
      }
      if (ids.length > 1 && !ids.includes(prefix)) return { error: '找到多个对话，请多输入几位编号。' };
      requested = ids.includes(prefix) ? prefix : ids[0];
      if (!requested) return { error: records.error ? `无法确认这个对话。${records.error}` : '找不到这个对话。' };
    }

    const { dispatches, sessions, boundaries } = readGraph(orchestration.db, requested, active.states);
    const relevantRuns = new Set(dispatches.map(row => row.runId));
    if (active.invalid.some(id => relevantRuns.has(id))) {
      warnings.push('当前流程状态文件无法读取，按派工记录显示。');
    }

    let chatData = {};
    if (records.db) {
      try {
        chatData = readChats(records.db, sessions, includeReplies);
        if (chatData.degraded) warnings.push('部分对话信息缺失，名称按派工记录显示。');
      } catch (error) {
        warnings.push(dbError(error, recordsLabel));
      }
    }
    return { requested, dispatches, boundaries, active: active.states, warnings: [...new Set(warnings)], ...chatData };
  } catch (error) {
    return { error: dbError(error, orchestrationLabel) };
  } finally {
    orchestration.db.close();
    records.db?.close();
  }
}
