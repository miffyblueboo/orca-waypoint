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
const currentStatuses = {
  running: '进行中', waiting: '等待回复', stopped: '已停下', paused: '已暂停', handling: '遇到问题',
};

const roles = { opus: 'Opus', sol: 'Sol', terra: 'Terra', astra: 'Astra' };
const aiNames = {
  ...roles, claude: 'Claude', codex: 'Codex', gemini: 'Gemini',
  cursor: 'Cursor', opencode: 'OpenCode', copilot: 'Copilot',
};
const taskTypes = [
  ['implement', '实现', 'implement implementation dev develop development code coding build 实现 开发'],
  ['revise', '修改', 'revise revision repair fix edit refactor 修改 修复'],
  ['test', '测试', 'test testing qa selfcheck 测试'],
  ['accept', '验收', 'accept acceptance verify verification validate judge 验收'],
  ['review', '审查', 'review audit inspect 审查 评审'],
  ['research', '调研', 'research investigate analysis analyze explore 调研 分析'],
  ['planning', '规划', 'plan planning design 规划 设计'],
  ['coordinate', '协调', 'lead coordinate coordination 协调'],
  ['setup', '准备环境', 'prepare setup 准备环境'],
  ['deploy', '部署', 'deploy release publish 部署 发布'],
  ['docs', '文档', 'doc docs document documentation 文档'],
  ['cleanup', '收尾', 'cleanup clean finish final 收尾'],
  ['produce', '制作', 'produce production 制作'],
  ['upload', '上传', 'upload 上传'],
  ['single', '执行', 'single execute 执行'],
];
const typeByAlias = new Map(taskTypes.flatMap(([key, label, aliases]) =>
  aliases.split(' ').map(alias => [alias, [key, label]])));
const childPhases = new Set(['implement', 'prepare', 'selfcheck', 'setup', 'test', 'sql', 'produce', 'upload', 'cleanup', 'single']);
const batchGap = 30 * 60 * 1000;
const underway = new Map([
  ['规划', '正在规划'], ['写代码', '正在写代码'], ['准备环境', '正在准备环境'],
  ['测试', '正在测试'], ['收尾', '正在收尾'], ['制作', '正在制作'],
  ['上传', '正在上传'], ['执行', '正在执行'],
]);

const bare = id => typeof id === 'string' ? id.replace(/^orca_session_id:/, '') : null;
const nonempty = value => typeof value === 'string' && value.trim() ? value.trim() : null;

export function timestamp(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (value === 0) return 0;
    return Math.abs(value) < 1e11 ? value * 1000 : value;
  }
  if (!nonempty(value)) return null;
  const text = value.trim().replace(' ', 'T');
  const ms = Date.parse(/(?:z|[+-]\d{2}:?\d{2})$/i.test(text) ? text : text + 'Z');
  return Number.isFinite(ms) ? ms : null;
}

const orderTime = row => timestamp(row.start) ?? timestamp(row.created) ?? Infinity;
const byTime = (a, b) => orderTime(a) - orderTime(b) ||
  (a.sequence ?? Infinity) - (b.sequence ?? Infinity) || a.id.localeCompare(b.id);

const readTaskType = title => title?.toLowerCase().replace(/-\d+$/, '');
const isTaskCode = text => /^[a-z][a-z\d]*(?:[-_][a-z\d]+)*$/i.test(text);

function knownActor(role, names = aiNames) {
  const name = nonempty(role)?.split('-')[0].toLowerCase();
  return Object.hasOwn(names, name) ? names[name] : null;
}

function withoutAbsolutePaths(title) {
  const quotedPath = /([`"'])(?:file:\/\/\/|\/(?!\/)|[a-z]:[\\/])[^\r\n]+?\1/gi;
  const barePath = /(^|[\s=（(\[:「：]|(?<=\p{Script=Han})(?=\/[a-z][^/\s]*\/|[a-z]:[\\/]))(?:file:\/\/\/|\/(?!\/)|[a-z]:[\\/])[^\s`"'<>|，。；、）)\]】」]+/giu;
  return title.replace(quotedPath, '').replace(barePath, '$1')
    .replace(/\s+([，。；、）)\]】」])/gu, '$1').trim();
}

function splitTaskTitle(title) {
  const dot = title.match(/^(.+?)\s*·\s*(.+)$/s);
  if (dot) {
    const text = dot[2].trim();
    if (typeByAlias.has(readTaskType(text)) || isTaskCode(text) || knownActor(dot[1])) {
      return [nonempty(dot[1]), text || title];
    }
    return [null, title];
  }

  const separated = title.match(/^(?:\[([\w-]+)\]\s*|([\w-]+)(?:\s*[:/：•|｜／—–]\s*|\s+-\s+|\s+))(.+)$/s);
  const role = separated?.[1] ?? separated?.[2];
  if (knownActor(role)) return [role, separated[3].trim() || title];

  const compact = title.match(/^([a-z]+(?:-\d+)?)-(\S.*)$/is);
  if (knownActor(compact?.[1])) return [compact[1], compact[2].trim()];
  return [null, title];
}

function ordinaryTask(row) {
  const title = nonempty(row.title) ?? nonempty(row.kind);
  if (!title) return { key: 'unnamed', label: '未命名任务', role: row.assignedRole };

  const [prefix, text] = splitTaskTitle(title);
  const role = (prefix && withoutAbsolutePaths(prefix)) || row.assignedRole;
  const code = readTaskType(text);
  const typed = typeByAlias.get(code);
  if (typed) return { key: typed[0], label: typed[1], role };

  const full = withoutAbsolutePaths(title);
  const isCode = isTaskCode(text);
  const readable = isCode ? code.replace(/[-_]+/g, ' ') : full.split(/\r?\n/, 1)[0].replace(/\s+/g, ' ');
  const characters = [...readable];
  const label = characters.length > 28 ? characters.slice(0, 27).join('') + '…' : readable;
  return {
    key: isCode ? 'type:' + code : full ? 'title:' + full.replace(/\s+/g, ' ') : 'unnamed',
    label: label || '未命名任务', title: full || undefined, role,
  };
}

function identify(row) {
  // A title without the workflow separator is kept as written.
  const [titleRole, titleKind] = (row.title ?? '').split(/\s+·\s+/, 2);
  return {
    kind: row.kind ?? titleKind ?? (titleRole || null),
    role: row.role ?? (titleKind ? titleRole : null),
  };
}

const workflowSteps = mode => typeof mode === 'string' && Object.hasOwn(workflows, mode) ? workflows[mode] : [];

function stepFor(mode, kind) {
  if (mode === 'single') return ['single', '执行'];
  const fallback = kind ?? '未知步骤';
  return workflowSteps(mode).find(([, , aliases]) => aliases.split(' ').includes(kind)) ?? [fallback, fallback];
}

function mergeDispatches(dispatches, states) {
  const all = new Map(dispatches.map(row => [row.id, { ...row, ...identify(row), assignedRole: row.role }]));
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
    (!parent.runId || !row.runId || parent.runId === row.runId) &&
    (parent.runId || row.runId || !parent.orcaRunId || !row.orcaRunId || parent.orcaRunId === row.orcaRunId));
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
  const roots = new Map(dispatches.map(row => [row.id, rootOf(row, byId, incoming)]));
  const batches = new Map();
  const batchByRoot = new Map();
  for (const root of [...new Set(roots.values())].sort(byTime)) {
    if (root.runId) continue;
    const key = JSON.stringify([root.creator, root.orcaRunId]);
    const previous = batches.get(key);
    const start = orderTime(root);
    const end = timestamp(root.end) ?? (dispatchStates.get(root.status)?.[0] === 'running' ? Infinity : start);
    const batch = previous && Number.isFinite(start) && start <= previous.end + batchGap
      ? previous : { id: root.id, end };
    batch.end = Math.max(batch.end, end);
    batches.set(key, batch);
    batchByRoot.set(root.id, batch.id);
  }
  for (const row of dispatches) {
    const root = roots.get(row.id);
    const workflowId = stateById.get(row.runId)?.id ?? root.runId ?? row.runId;
    const id = workflowId ?? batchByRoot.get(root.id);
    if (!rounds.has(id)) rounds.set(id, { id, captain: root.creator, ordinary: !workflowId, rows: [] });
    rounds.get(id).rows.push(row);
  }

  const belongs = [...rounds.values()].filter(round =>
    round.captain === requested || round.rows.some(row => row.session === requested));
  const isCaptain = belongs.some(round => round.captain === requested);
  const candidates = isCaptain ? belongs.filter(round => round.captain === requested) : belongs;
  candidates.sort((a, b) => {
    const latest = round => !round.ordinary && round.rows.findLast(row => row.kind === 'coordinate' && row.creator === round.captain);
    const time = round => timestamp(latest(round)?.start) ?? timestamp(round.state?.created) ?? orderTime(round.rows[0] ?? {});
    return time(a) - time(b) || a.id.localeCompare(b.id);
  });
  const selected = candidates.at(-1);
  if (!selected) return { rounds: [], selected: null };
  return { rounds: [...rounds.values()].filter(round => round.captain === selected.captain), selected };
}

function displayName(role, chat, ordinary) {
  const names = ordinary ? aiNames : roles;
  const modelName = Object.keys(names).find(key => chat?.model?.toLowerCase().includes(key));
  const provider = nonempty(chat?.provider);
  const modelProvider = ordinary && chat?.model ? knownActor(provider) : null;
  return names[modelName] ?? modelProvider ?? knownActor(role, names) ?? nonempty(role) ?? provider ?? '未知 AI';
}

function conversation(id, row, chats, numbers, ordinary) {
  const chat = chats[id];
  const model = nonempty(row?.model) ?? nonempty(chat?.model);
  return {
    id: id ?? null,
    name: nonempty(chat?.name),
    actor: displayName(row?.role, { ...chat, model }, ordinary),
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
  const duration = start !== null && durationUntil !== null ? durationUntil - start : null;
  return {
    id: row.id, state, status, start, end,
    duration: Number.isFinite(duration) && duration >= 0 ? duration : null,
    reason: failureReason(row.reason),
    reply: getReply(row),
  };
}

function workflowStep(state) {
  return ['blocked', 'triage', 'limit'].includes(state.step) ? nonempty(state.resume) : state.step;
}

function paused(index, runningElsewhere) {
  const work = runningElsewhere ? '当前步骤没有正在进行的派工。' : '没有正在进行的派工。';
  return { state: 'paused', title: '已暂停', index, note: work + '需要继续时，请回到主对话。' };
}

function workflowStatus(steps, state, children, coordinator, details, actor) {
  const { mode, step } = state;
  const phase = workflowStep(state);
  const current = phase ? stepFor(mode, phase)[0] : null;
  const index = steps.findIndex(item => item.key === current);
  const name = steps[index]?.label;
  if (state.scope === 'stop' || state.cancelRequested) {
    const wrappingUp = stepFor('dev', step)[0] === 'cleanup';
    return { state: 'stopped', title: wrappingUp ? '已叫停，正在收尾' : '已停下', index };
  }
  if (step === 'blocked' || step === 'permission') {
    const title = name && step === 'blocked' ? `停在${name}` : name ?? '等待回复';
    return { state: 'waiting', title, index, action: `${steps[index]?.latest?.actor ?? actor} 在等你回复` };
  }
  const handling = step === 'triage' || step === 'limit';
  if (handling) {
    return { state: 'handling', title: '遇到问题，正在处理', index, note: name ? `停在${name}这一步。` : null };
  }
  const leadStatus = details.get(coordinator?.id)?.state;
  const leadSettled = leadStatus === 'done' || leadStatus === 'incomplete';
  const running = row => details.get(row.id)?.state === 'running';
  const currentChildren = childPhases.has(phase) ? children.filter(row => row.kind === phase) : [];
  const latestChild = details.get(currentChildren.at(-1)?.id)?.state;
  if (!currentChildren.some(running) && (latestChild === 'incomplete' || leadSettled)) {
    return paused(index, leadStatus === 'running' || children.some(running));
  }
  const title = underway.get(name);
  return { state: 'running', title: title ?? name ?? step, index,
    note: title ? null : '工作流报告了未识别的阶段，按原始值显示。' };
}

function dispatchProgress(steps, rows, children, details, stepOf) {
  const statusOf = row => details.get(row.id).state;
  const latestChild = children.findLast(row => statusOf(row) === 'running');
  const hasCoordinator = rows.some(row => statusOf(row) === 'running');
  const current = latestChild ?? (hasCoordinator ? children.at(-1) ?? rows.findLast(row => statusOf(row) === 'running') : null);
  if (current && statusOf(current) !== 'unknown') {
    const index = steps.findIndex(step => step.key === stepOf(current)[0]);
    if (!latestChild && statusOf(current) === 'incomplete') return paused(index, true);
    if (!latestChild) return { state: 'running', title: '协调者正在跟进这一步', index };
    const label = steps[index].label;
    return { state: 'running', title: underway.get(label) ?? label, index };
  }
  if (rows.some(row => statusOf(row) === 'unknown')) {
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
  const { rows, state, captain, ordinary } = round;
  const kinds = rows.map(row => row.kind);
  const storedMode = typeof state?.mode === 'string' ? state.mode : null;
  const mode = ordinary ? 'dispatch' : storedMode ?? (kinds.some(kind => ['produce', 'media-plan', 'media-review', 'permission', 'upload', 'draft'].includes(kind))
    ? 'media' : kinds.includes('single') ? 'single' : 'dev');
  const tasks = ordinary ? new Map(rows.map(row => [row.id, ordinaryTask(row)])) : null;
  const stepOf = row => {
    const task = tasks?.get(row.id);
    return task ? [task.key, task.label] : stepFor(mode, row.kind);
  };
  const isCoordinator = row => row.creator === captain &&
    (ordinary ? tasks.get(row.id).key === 'coordinate' : row.kind === 'coordinate' || row.id === state?.lead?.dispatch);
  const leads = rows.filter(isCoordinator);
  const children = rows.filter(row => !isCoordinator(row));
  const numbers = new Map();
  const chatFor = row => {
    const role = ordinary ? tasks.get(row.id).role : row.role;
    return conversation(row.session, { ...row, role }, chats, numbers, ordinary);
  };
  for (const row of children) {
    if (row.session && !numbers.has(row.session)) numbers.set(row.session, numbers.size + 1);
  }

  const buckets = groupBy(rows, row => stepOf(row)[0]);
  const template = workflowSteps(mode);
  const definitions = new Map(template.filter(([key]) => state || buckets.has(key))
    .map(([key, label]) => [key, label]));
  for (const row of rows) definitions.set(...stepOf(row));
  if (state) {
    const kind = workflowStep(state);
    if (nonempty(kind)) definitions.set(...stepFor(mode, kind));
  }

  const detail = new Map(rows.map(row => [row.id, dispatchDetail(row, getReply, now)]));
  const running = row => Number(detail.get(row.id).state === 'running');
  const steps = [...definitions].map(([key, label]) => {
    const attempts = buckets.get(key) ?? [];
    const recent = attempts.at(-1);
    const actors = new Set(attempts.map(row => chatFor(row).actor));
    const chatsById = groupBy(attempts, row => row.session ?? row.id);
    const orderedChats = [...chatsById.values()].sort((a, b) => {
      const latestA = a.at(-1);
      const latestB = b.at(-1);
      return running(latestB) - running(latestA) || byTime(latestB, latestA);
    });
    const conversations = orderedChats.map(entries => {
      const row = entries.at(-1);
      return {
        ...chatFor(row),
        viewed: Boolean(row.session && row.session === requested),
        attempts: entries.map(entry => detail.get(entry.id)),
      };
    });
    return {
      key, label, title: tasks?.get(recent?.id)?.title ?? null, count: attempts.length, actors: [...actors], conversations,
      state: detail.get(recent?.id)?.state ?? 'upcoming',
      status: detail.get(recent?.id)?.status ?? '未开始',
      latest: recent?.session ? chatFor(recent) : null,
    };
  });

  const coordinator = leads.find(row => row.id === state?.lead?.dispatch) ?? leads.at(-1);
  const lead = coordinator ? chatFor(coordinator) : null;
  const actor = lead?.actor && lead.actor !== '未知 AI' ? lead.actor : '协调者';
  const status = state ? workflowStatus(steps, state, children, coordinator, detail, actor)
    : dispatchProgress(steps, rows, children, detail, stepOf);
  // The coordinator stays assigned beyond planning. The live cursor can show
  // that planning is complete while its dispatch is still underway.
  if (state && status.index > 0 && steps[0].key === 'planning' && steps[0].state === 'running') {
    steps[0].state = 'done';
    steps[0].status = '完成';
  }

  if (state) {
    const reached = steps.findLastIndex((step, i) => i < template.length && (i === status.index || step.count > 0));
    for (const [i, step] of steps.entries()) {
      if (i === status.index || step.count) continue;
      if (status.state === 'stopped') {
        Object.assign(step, { state: 'skipped', status: '未执行' });
      } else if (i < reached) {
        const permission = mode === 'media' && step.key === 'permission';
        Object.assign(step, permission ? { state: 'done', status: '完成' } : { state: 'skipped', status: '已跳过' });
      }
    }
  }
  if (status.index >= 0 && currentStatuses[status.state]) {
    steps[status.index].current = true;
    steps[status.index].state = status.state;
    steps[status.index].status = currentStatuses[status.state];
  }

  return {
    id: round.id, number: index, mode, ...status, steps,
    startedAt: timestamp(leads[0]?.start ?? rows[0]?.start ?? state?.created),
    orderAt: ordinary ? timestamp(rows[0]?.start ?? rows[0]?.created) :
      timestamp(coordinator?.start ?? state?.created ?? rows[0]?.start ?? rows[0]?.created),
    captain: { ...conversation(captain, null, chats, numbers), viewed: captain === requested },
    coordinator: lead,
    dispatchCount: children.length,
    conversationCount: new Set(children.map(row => row.session).filter(Boolean)).size,
  };
}

export function summarize(data, { onReplyWindow } = {}) {
  const { requested, dispatches = [], active = [], warnings = [], boundaries = [], chats = {}, replies = {} } = data;
  if (data.error) return { message: data.error, rounds: [] };

  const merged = mergeDispatches(dispatches, active);
  const { rounds, selected } = collectRounds(merged, active, requested);
  if (!selected) return { requested, message: '这个对话没有派出任务。', warnings, rounds: [] };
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
