import { activeDispatches } from './workflow-state.mjs';

const workflows = {
  dev: [
    ['planning', '规划', 'ready planning coordinate'],
    ['implement', '写代码', 'implement selfcheck review'],
    ['setup', '准备环境', 'prepare setup'],
    ['test', '测试', 'test judge sql'],
    ['cleanup', '收尾', 'cleanup final finish purging'],
  ],
  media: [
    ['planning', '规划', 'draft planning media-plan coordinate'],
    ['produce', '制作', 'produce media-review'],
    ['permission', '等你定稿', 'permission'],
    ['upload', '上传', 'upload'],
    ['cleanup', '收尾', 'cleanup final finish purging'],
  ],
  single: [['single', '执行', 'single']],
};

const dispatchStates = new Map([
  ['completed', ['done', '完成']],
  ['failed', ['incomplete', '没完成']],
  ['pending', ['running', '进行中']],
  ['dispatched', ['running', '进行中']],
  ['circuit_broken', ['incomplete', '已中止']],
]);

const roles = { opus: 'Opus', sol: 'Sol', terra: 'Terra', astra: 'Astra' };
const underway = new Map([
  ['规划', '正在规划'], ['写代码', '正在写代码'], ['准备环境', '正在准备环境'],
  ['测试', '正在测试'], ['收尾', '正在收尾'], ['制作', '正在制作'],
  ['上传', '正在上传'], ['执行', '正在执行'],
]);

const bare = id => typeof id === 'string' ? id.replace(/^orca_session_id:/, '') : null;
const nonempty = value => typeof value === 'string' && value.trim() ? value.trim() : null;

export function timestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? (Math.abs(value) < 1e11 ? value * 1000 : value) : null;
  if (!nonempty(value)) return null;
  const text = value.trim().replace(' ', 'T');
  const ms = Date.parse(/(?:z|[+-]\d{2}:?\d{2})$/i.test(text) ? text : text + 'Z');
  return Number.isFinite(ms) ? ms : null;
}

const orderTime = row => timestamp(row.start) ?? timestamp(row.created) ?? Infinity;
const byTime = (a, b) => orderTime(a) - orderTime(b) ||
  (a.sequence ?? Infinity) - (b.sequence ?? Infinity) || a.id.localeCompare(b.id);

function identify(row) {
  // A title without the workflow separator is kept as written.
  const [titleRole, titleKind] = (row.title ?? '').split(/\s+·\s+/, 2);
  return {
    kind: row.kind ?? titleKind ?? (titleRole || '未知步骤'),
    role: row.role ?? (titleKind ? titleRole : null),
  };
}

function stepFor(mode, kind) {
  if (mode === 'single') return ['single', '执行'];
  return workflows[mode]?.find(([, , aliases]) => aliases.split(' ').includes(kind)) ?? [kind, kind];
}

function mergeDispatches(dispatches, states) {
  const all = new Map(dispatches.map(row => [row.id, { ...row, ...identify(row) }]));
  for (const state of states) {
    for (const item of activeDispatches(state)) {
      const stored = all.get(item.dispatch);
      const observedStatus = { succeeded: 'completed', failed: 'failed' }[item.outcome];
      all.set(item.dispatch, {
        ...stored,
        id: item.dispatch,
        creator: stored?.creator ?? bare(item.parent) ?? bare(state.captain),
        session: stored?.session ?? bare(item.session),
        parentId: stored?.parentId ?? item.parentDispatch,
        runId: state.id,
        kind: nonempty(item.kind) ?? stored?.kind ?? '未知步骤',
        role: item.role ?? stored?.role,
        model: Array.isArray(item.actual) ? item.actual[0] : stored?.model,
        status: observedStatus ?? stored?.status ?? (item.begun ? 'dispatched' : 'pending'),
        start: stored?.start ?? item.created,
      });
    }
  }
  return [...all.values()].filter(row => row.creator !== row.session).sort(byTime);
}

function parentOf(row, byId, incoming) {
  if (row.parentId && byId.has(row.parentId)) return byId.get(row.parentId);
  const eligible = (incoming.get(row.creator) ?? []).filter(parent =>
    parent.id !== row.id && orderTime(parent) <= orderTime(row) &&
    (!parent.runId || !row.runId || parent.runId === row.runId));
  return eligible.findLast(parent => row.runId && parent.runId === row.runId) ?? eligible.at(-1);
}

function groupBy(items, keyFor) {
  const groups = new Map();
  for (const item of items) {
    const key = keyFor(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

function rootOf(row, byId, incoming) {
  const visited = new Set([row.id]);
  for (let parent = parentOf(row, byId, incoming); parent && !visited.has(parent.id); parent = parentOf(row, byId, incoming)) {
    visited.add(parent.id);
    row = parent;
  }
  return row;
}

function collectRounds(dispatches, states, requested) {
  const byId = new Map(dispatches.map(row => [row.id, row]));
  const incoming = groupBy(dispatches.filter(row => row.session), row => row.session);
  const stateById = new Map(states.map(state => [state.id, state]));
  const rounds = new Map();
  for (const state of states) {
    rounds.set(state.id, { id: state.id, captain: bare(state.captain), state, rows: [] });
  }
  for (const row of dispatches) {
    const ownState = stateById.get(row.runId);
    const root = rootOf(row, byId, incoming);
    const id = ownState?.id ?? root.runId ?? row.runId ?? root.id;
    if (!rounds.has(id)) rounds.set(id, { id, captain: root.creator, rows: [] });
    rounds.get(id).rows.push(row);
  }

  const belongs = [...rounds.values()].filter(round =>
    round.captain === requested || round.rows.some(row => row.session === requested));
  const isCaptain = belongs.some(round => round.captain === requested);
  const candidates = isCaptain ? belongs.filter(round => round.captain === requested) : belongs;
  candidates.sort((a, b) => {
    const latest = round => round.rows.findLast(row => row.kind === 'coordinate' && row.creator === round.captain);
    const time = round => timestamp(latest(round)?.start) ?? timestamp(round.state?.created) ?? orderTime(round.rows[0] ?? {});
    return time(a) - time(b) || a.id.localeCompare(b.id);
  });
  const selected = candidates.at(-1);
  if (!selected) return { rounds: [], selected: null };
  return { rounds: [...rounds.values()].filter(round => round.captain === selected.captain), selected };
}

function displayName(role, chat) {
  const roleName = nonempty(role)?.split('-')[0].toLowerCase();
  const modelName = Object.keys(roles).find(key => chat?.model?.toLowerCase().includes(key));
  return roles[modelName] ?? roles[roleName] ?? nonempty(role) ?? nonempty(chat?.provider) ?? '未知 AI';
}

function conversation(id, row, chats, numbers) {
  const chat = chats[id];
  const model = nonempty(row?.model) ?? nonempty(chat?.model);
  return {
    id,
    name: nonempty(chat?.name),
    actor: displayName(row?.role, { ...chat, model }),
    model,
    number: numbers.get(id) ?? null,
  };
}

function replyWindows(dispatches, boundaries) {
  const unique = new Map([...boundaries, ...dispatches].filter(row => row.session && timestamp(row.start) !== null)
    .map(row => [row.id, row]));
  const windows = groupBy([...unique.values()].sort(byTime), row => row.session);
  const nextStart = new Map();
  for (const rows of windows.values()) {
    for (let index = 0; index + 1 < rows.length; index++) {
      nextStart.set(rows[index].id, timestamp(rows[index + 1].start));
    }
  }
  return row => {
    const start = timestamp(row.start);
    if (start === null || !row.session) return null;
    return { session: row.session, start, until: nextStart.get(row.id) ?? Infinity };
  };
}

export function lastReply(replies, { start, until }) {
  let last = null;
  let lastAt = -Infinity;
  for (const reply of replies) {
    const at = timestamp(reply.at);
    if (at !== null && at >= start && at < until && at >= lastAt && nonempty(reply.text)) {
      last = reply.text;
      lastAt = at;
    }
  }
  return last;
}

function failureReason(value) {
  const text = nonempty(value);
  if (!text || !(text.startsWith('{') || text.startsWith('['))) return text;

  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return null;
  }
  if (report?.provenance !== 'worker_report') return null;

  const body = nonempty(report.body);
  // Workflow receipts only tell the coordinator how to collect the result.
  const collectCommand = /^(?:(?:先|仅)执行\s+)?(?:python3?\s+(?:-B\s+)?)?\S*\bflow\.py\s+collect(?:\s|$)/u;
  return body && !collectCommand.test(body) ? report.body : null;
}

function dispatchDetail(row, getReply, now) {
  const [state, status] = dispatchStates.get(row.status) ?? ['unknown', nonempty(row.status) ?? '状态未知'];
  const start = timestamp(row.start);
  const end = timestamp(row.end);
  const durationUntil = end ?? (state === 'running' ? now : null);
  return {
    id: row.id, state, status, start, end,
    duration: start !== null && durationUntil !== null && durationUntil >= start ? durationUntil - start : null,
    reason: failureReason(row.reason),
    reply: getReply(row),
  };
}

function flowStatus(steps, state, formatted, fallbackActor) {
  const { mode, step, resume } = state ?? {};
  const waiting = step === 'blocked' || (mode === 'media' && step === 'permission');
  const handling = step === 'triage' || step === 'limit';
  if (state) {
    const currentKind = (waiting || handling) && step !== 'permission' ? nonempty(resume) : step;
    const current = currentKind ? stepFor(mode, currentKind)[0] : null;
    const index = steps.findIndex(item => item.key === current);
    const name = steps[index]?.label;
    const actor = steps[index]?.latest?.actor ?? fallbackActor;
    if (waiting) {
      const title = name && step === 'blocked' ? `停在${name}` : name ?? '等待回复';
      return { state: 'waiting', title, index, action: `${actor} 在等你回复` };
    }
    if (handling) return { state: 'running', title: '遇到问题，正在处理', index, note: name ? `停在${name}这一步。` : null };
    const title = underway.get(name);
    return { state: 'running', title: title ?? name ?? step, index,
      note: title ? null : '工作流报告了未识别的阶段，按原始值显示。' };
  }
  if (formatted.some(item => item.state === 'running' || item.state === 'unknown')) {
    return { state: 'unknown', title: '当前进度待确认', index: -1, note: '按现有派工记录显示，暂时无法确认当前步骤。' };
  }
  const missing = steps.filter(item => item.state === 'incomplete');
  if (missing.length) {
    const step = missing.find(item => item.key === 'test') ?? missing.at(-1);
    return { state: 'incomplete', title: `已结束，${step.label}没完成`, index: steps.length - 1 };
  }
  return { state: 'done', title: '已完成', index: steps.length - 1 };
}

function summarizeRound(round, index, chats, getReply, requested, now) {
  const { rows, state, captain } = round;
  const isCoordinator = row => row.kind === 'coordinate' && row.creator === captain;
  const leads = rows.filter(isCoordinator);
  const children = rows.filter(row => !isCoordinator(row));
  const kinds = rows.map(row => row.kind);
  const mode = state?.mode ?? (kinds.some(kind => ['produce', 'media-plan', 'media-review', 'permission', 'upload', 'draft'].includes(kind))
    ? 'media' : kinds.includes('single') ? 'single' : 'dev');
  const numbers = new Map();
  for (const row of children) {
    if (row.session && !numbers.has(row.session)) numbers.set(row.session, numbers.size + 1);
  }

  const buckets = groupBy(rows, row => stepFor(mode, row.kind)[0]);
  const definitions = new Map((workflows[mode] ?? []).filter(([key]) => state || buckets.has(key))
    .map(([key, label]) => [key, label]));
  for (const row of rows) definitions.set(...stepFor(mode, row.kind));
  if (state) {
    const kind = ['blocked', 'triage', 'limit'].includes(state.step) ? state.resume : state.step;
    if (nonempty(kind)) definitions.set(...stepFor(mode, kind));
  }

  const detail = new Map(rows.map(row => [row.id, dispatchDetail(row, getReply, now)]));
  const running = row => Number(detail.get(row.id).state === 'running');
  const steps = [...definitions].map(([key, label]) => {
    const attempts = buckets.get(key) ?? [];
    const recent = attempts.at(-1);
    const actors = new Set(attempts.map(row => conversation(row.session, row, chats, numbers).actor));
    const chatsById = groupBy(attempts, row => row.session ?? row.id);
    const orderedChats = [...chatsById.values()].sort((a, b) => {
      const latestA = a.at(-1);
      const latestB = b.at(-1);
      return running(latestB) - running(latestA) || byTime(latestB, latestA);
    });
    const conversations = orderedChats.map(entries => {
      const row = entries.at(-1);
      return {
        ...conversation(row.session, row, chats, numbers),
        viewed: Boolean(row.session && row.session === requested),
        attempts: entries.map(entry => detail.get(entry.id)),
      };
    });
    return {
      key, label, count: attempts.length, actors: [...actors], conversations,
      state: detail.get(recent?.id)?.state ?? 'upcoming',
      status: detail.get(recent?.id)?.status ?? '未开始',
      latest: recent?.session ? conversation(recent.session, recent, chats, numbers) : null,
    };
  });

  const coordinator = leads.at(-1);
  const actor = coordinator?.session ? conversation(coordinator.session, coordinator, chats, numbers).actor : '协调者';
  const status = flowStatus(steps, state, [...detail.values()], actor === '未知 AI' ? '协调者' : actor);
  // The coordinator stays assigned beyond planning. The live cursor can show
  // that planning is complete while its dispatch is still underway.
  if (state && status.index > 0 && steps[0].key === 'planning' && steps[0].state === 'running') {
    steps[0].state = 'done';
    steps[0].status = '完成';
  }

  // A live step uses the workflow cursor, even if an earlier attempt finished.
  if (status.index >= 0 && state) {
    steps[status.index].current = true;
    steps[status.index].state = status.state;
    steps[status.index].status = status.state === 'waiting' ? '等待回复' : '进行中';
  }

  return {
    id: round.id, number: index, mode, ...status, steps,
    startedAt: timestamp(leads[0]?.start ?? rows[0]?.start ?? state?.created),
    orderAt: timestamp(coordinator?.start ?? state?.created ?? rows[0]?.start),
    captain: { ...conversation(captain, null, chats, numbers), viewed: captain === requested },
    coordinator: coordinator ? conversation(coordinator.session, coordinator, chats, numbers) : null,
    dispatchCount: children.length,
    conversationCount: new Set(children.map(row => row.session).filter(Boolean)).size,
  };
}

export function summarize(data, { onReplyWindow } = {}) {
  const { requested, dispatches = [], active = [], warnings = [], boundaries = [], chats = {}, replies = {} } = data;
  if (data.error) return { message: data.error, rounds: [] };

  const merged = mergeDispatches(dispatches, active);
  const { rounds, selected } = collectRounds(merged, active, requested);
  if (!selected) return { message: '这个对话没有派出任务。', warnings, rounds: [] };
  const windowFor = replyWindows(merged, boundaries);
  const getReply = row => {
    const window = windowFor(row);
    if (!window) return null;
    onReplyWindow?.(row.id, window);
    return lastReply(replies[window.session] ?? [], window);
  };
  const now = timestamp(data.now) ?? Date.now();
  const ordered = rounds.map(round => summarizeRound(round, 0, chats, getReply, requested, now))
    .sort((a, b) => (a.orderAt ?? Infinity) - (b.orderAt ?? Infinity) || a.id.localeCompare(b.id));
  ordered.forEach((round, index) => { round.number = index + 1; });
  return { requested, rounds: ordered, selected: selected.id, warnings, simulated: data.simulated === true };
}
