import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { findVisibleTab } from '../src/click-tab.mjs';
import { describeSessionTab, findSessionTab, matchWorkspace, profileWorkspaceId, resolveCurrentTab } from '../src/current-session.mjs';
import activate, { snapshotReader } from '../src/worker.mjs';

const captain = '11111111-1111-4111-8111-111111111111';
const child = '22222222-2222-4222-8222-222222222222';
const tabId = id => 'structured-agent-session-' + id;

function jsonResult(result) {
  assert.deepStrictEqual(result, JSON.parse(JSON.stringify(result)));
  return result;
}

test('当前对话只来自选中的分组，终端和编辑器不沿用另一个分组的对话', () => {
  const groups = [
    { id: 'left', activeTabId: tabId(captain) },
    { id: 'right', activeTabId: tabId(child) },
  ];
  const tabs = [{ id: tabId(child), label: '子对话', contentType: 'agent-session' }];
  assert.deepEqual(resolveCurrentTab(groups, 'right', 'agent-session', tabs), { id: child, name: '子对话' });
  assert.equal(resolveCurrentTab([groups[0]], null, 'agent-session').id, captain);
  assert.equal(resolveCurrentTab(groups, null, 'agent-session').id, undefined);
  assert.equal(resolveCurrentTab(groups, 'right', 'terminal').message, '当前标签页没有打开对话。');
  assert.equal(resolveCurrentTab(groups, 'right', 'file').id, undefined);
});

test('跨工作区定位匹配路径和执行主机，路径不唯一时不给错误的跳转', () => {
  const location = { workspaceId: 'repo::/project', executionHostId: 'local', workspaceKind: 'git-worktree' };
  const local = { id: 'wt2:local:fixture', path: '/project', kind: 'worktree', hostId: 'local' };
  const remote = { ...local, id: 'wt2:ssh:fixture', hostId: 'ssh:server' };
  const folder = { ...local, id: 'folder:fixture', kind: 'folder' };
  assert.equal(matchWorkspace(location, [remote, local]), local);
  assert.equal(matchWorkspace(location, [remote, folder]), folder);
  assert.equal(matchWorkspace({ ...location, workspaceId: folder.id }, [local, folder]), folder);
  assert.equal(matchWorkspace({ ...location, workspaceId: 'worktree:fixture' }, [local, folder]), folder);
  assert.equal(matchWorkspace(location, [local, folder]), local);
  assert.equal(matchWorkspace({ ...location, workspaceKind: null }, [local, folder]), null);
  assert.equal(matchWorkspace(location, [remote]), null);
  assert.equal(matchWorkspace(location, [local, { ...local, id: 'different' }]), null);
});

test('Orca 工作区 identity 由 workspace.list 映射到 profile-state 的分片键', async () => {
  const workspace = { id: 'identity:wt2:local:fixture', projectId: 'repo', path: '/project', kind: 'worktree' };
  assert.equal(profileWorkspaceId(workspace), 'repo::/project');
  const handlers = new Map();
  let listCalls = 0;
  const reader = { snapshot: (id, revision) => ({ id, revision }) };
  activate({
    panels: { handle: (name, handler) => handlers.set(name, handler) },
    host: { call: async method => {
      assert.equal(method, 'workspace.list');
      listCalls++;
      return { workspaces: [workspace] };
    } },
  }, { reader });
  const snapshot = handlers.get('waypoint.snapshot');
  const ctx = { signal: new AbortController().signal };
  for (const revision of [null, 'existing']) {
    assert.deepEqual(await snapshot({ workspaceId: workspace.id, revision }, ctx), { id: 'repo::/project', revision });
  }
  assert.equal(listCalls, 1);
});

test('当前对话和数据指纹没变时跳过重算，回复按派工懒加载', () => {
  let focused = captain;
  let stamp = '1';
  let reads = 0;
  const worker = snapshotReader({
    current: () => ({ id: focused }),
    stamp: () => stamp,
    read: (requested, options) => {
      reads++;
      assert.equal(options.includeReplies, false);
      return { requested, dispatches: [{ id: 'one', session: child, creator: captain, status: 'dispatched',
        title: 'SOL · implement', start: '2026-12-26T00:00:00.000Z' }] };
    },
  });
  const first = jsonResult(worker.snapshot('workspace'));
  assert.equal(first.data.requested, captain);
  assert.equal(first.data.rounds[0].steps[0].conversations[0].attempts[0].reply, null);
  assert.deepEqual(worker.window('one'), { session: child, start: Date.UTC(2026, 11, 26), until: Infinity });
  assert.deepEqual(jsonResult(worker.snapshot('workspace', first.revision)), { unchanged: true });
  assert.equal(reads, 1);
  stamp = '2';
  assert.deepEqual(worker.snapshot('workspace', first.revision), { unchanged: true });
  assert.equal(reads, 2);
  focused = child;
  const next = worker.snapshot('workspace', first.revision);
  assert.equal(next.data.requested, child);
  assert.equal(next.data.rounds[0].steps[0].conversations[0].viewed, true);
  assert.equal(reads, 3);
});

test('工作流快照各状态的响应可原样通过 JSON 桥接', async () => {
  const fixture = readFileSync(new URL('./fixtures/flow.json', import.meta.url), 'utf8');
  const signal = new AbortController().signal;
  const handlers = new Map();
  let source;
  const reader = snapshotReader({ current: () => ({ id: 'demo-main' }),
    read: () => source, stamp: () => JSON.stringify(source) });
  activate({ panels: { handle: (name, handler) => handlers.set(name, handler) } }, { reader });
  const snapshot = handlers.get('waypoint.snapshot');
  for (const [stage, expected, mode = 'dev'] of [
    ['setup', 'running'], ['blocked', 'waiting'], ['stop', 'stopped'],
    ['test', 'paused'], ['triage', 'handling'], ['finished', 'done'], ['future-stage', 'running'],
    ['future-stage', 'running', 'constructor'], ['future-stage', 'running', Infinity],
  ]) {
    source = JSON.parse(fixture);
    const flow = source.active[0];
    if (stage === 'finished') {
      source.active = [];
      for (const row of source.dispatches) row.status = 'completed';
    } else {
      Object.assign(flow, { mode, step: stage, resume: 'test' });
      if (stage === 'stop') Object.assign(flow, { scope: 'stop', step: 'cleanup' });
    }
    const result = jsonResult(await snapshot({ workspaceId: 'workspace' }, { signal }));
    const round = result.data.rounds[0];
    assert.equal(round.state, expected, stage);
    if (stage === 'future-stage') {
      assert.equal(round.title, stage);
      assert.equal(round.mode, typeof mode === 'string' ? mode : 'dev');
    }
  }
});

test('普通派工、空快照和读取失败的响应可原样通过 JSON 桥接', () => {
  const current = () => ({ id: captain });
  const rows = [
    { id: 'typed', title: 'SOL · test-1', session: child, start: -0, end: 5 },
    { id: 'natural', title: '查找日历筛选异常', session: child, start: -Number.MAX_VALUE, end: Number.MAX_VALUE },
    { id: 'untitled', created: 6, start: NaN, end: Infinity },
  ].map(row => ({ creator: captain, orcaRunId: 'fixture-run', status: 'completed', ...row }));
  const reader = snapshotReader({ current, stamp: () => 'fixture',
    read: requested => ({ requested, dispatches: rows }) });
  const snapshot = jsonResult(reader.snapshot('workspace'));
  const steps = snapshot.data.rounds[0].steps;
  assert.deepEqual(steps.map(step => step.label).sort(), ['未命名任务', '查找日历筛选异常', '测试']);
  const typed = steps.find(step => step.key === 'test');
  const natural = steps.find(step => step.label === '查找日历筛选异常');
  const untitled = steps.find(step => step.key === 'unnamed');
  assert.equal(typed.title, null);
  assert.equal(typed.conversations[0].attempts[0].start, 0);
  assert.equal(typed.conversations[0].attempts[0].duration, 5000);
  assert.equal(natural.title, '查找日历筛选异常');
  assert.equal(natural.conversations[0].attempts[0].duration, null);
  assert.equal(untitled.conversations[0].id, null);
  assert.equal(untitled.conversations[0].attempts[0].end, null);
  assert.deepEqual(jsonResult(reader.snapshot('workspace', snapshot.revision)), { unchanged: true });

  const empty = snapshotReader({ current, stamp: () => 'fixture', read: requested => ({ requested }) });
  assert.equal(jsonResult(empty.snapshot('workspace')).data.message, '这个对话没有派出任务。');
  const failed = snapshotReader({ current, stamp: () => 'fixture', read: () => ({ error: '读取失败' }) });
  assert.equal(jsonResult(failed.snapshot('workspace')).data.message, '读取失败');
  const noChat = snapshotReader({ current: () => ({ message: '当前标签页没有打开对话。' }) });
  assert.equal(jsonResult(noChat.snapshot('workspace')).data.message, '当前标签页没有打开对话。');
});

test('快照读取上下文失败、工作区找不到和请求取消的响应可原样通过 JSON 桥接', async () => {
  const handlers = new Map();
  activate({ panels: { handle: (name, handler) => handlers.set(name, handler) },
    host: { call: async method => {
      if (method === 'workspace.readContext') throw new Error('fixture');
      assert.equal(method, 'workspace.list');
      return { workspaces: [] };
    } },
  });
  const snapshot = handlers.get('waypoint.snapshot');
  const signal = new AbortController().signal;
  assert.equal(jsonResult(await snapshot({}, { signal })).data.message, '无法读取 Orca 的当前工作区。');
  assert.equal(jsonResult(await snapshot({ workspaceId: 'identity:missing' }, { signal })).data.message,
    '暂时无法读取当前工作区对应的对话。');
  assert.equal(jsonResult(await snapshot({ workspaceId: 'workspace' }, { signal: AbortSignal.abort() })), null);
});

test('回复原文、无回复、读取错误和找不到派工的响应可原样通过 JSON 桥接', async () => {
  const handlers = new Map();
  const replies = new Map([['reply', { text: '示例回复原文' }], ['empty', { text: null }], ['error', { error: '读取失败' }]]);
  activate({ panels: { handle: (name, handler) => handlers.set(name, handler) } }, {
    reader: { window: id => replies.has(id) ? { id } : null },
    reply: ({ id }) => replies.get(id),
  });
  const getReply = handlers.get('waypoint.reply');
  for (const [id, expected] of replies) {
    assert.deepEqual(jsonResult(await getReply({ id })), expected);
  }
  for (const input of [{ id: 'missing' }, null]) {
    assert.deepEqual(jsonResult(await getReply(input)), { text: null });
  }
});

test('同名标签按布局而非数据库返回顺序定位，布局缺失时无法判定', () => {
  const first = { id: tabId(captain), label: '任务甲' };
  const second = { id: tabId(child), label: '任务甲' };
  const groups = [{ id: 'right', tabOrder: [second.id] }, { id: 'left', tabOrder: [first.id] }];
  const layout = { type: 'split', first: { type: 'leaf', groupId: 'left' },
    second: { type: 'leaf', groupId: 'right' } };
  assert.deepEqual(describeSessionTab(second, [second, first], groups, layout), {
    state: 'open', name: '任务甲', count: 2, position: 1, titles: ['任务甲', '任务甲'], scrollOffset: null,
  });
  assert.equal(describeSessionTab(second, [first, second], groups).state, 'ambiguous');
  assert.equal(describeSessionTab(second, [first, second], [groups[1]]).state, 'ambiguous');
  assert.equal(findSessionTab(child, 'fixture', '/missing-waypoint-profile').state, 'profile-error');
});

test('改名标签用同一个显示名更新面板和定位标签，空白改名回退到原名', () => {
  const renamed = { id: tabId(child), label: '原对话名', customLabel: '  任务甲  ' };
  const original = { id: tabId(captain), label: '任务甲', customLabel: '   ' };
  const group = (...tabs) => [{ id: 'main', activeTabId: tabs.at(-1).id, tabOrder: tabs.map(tab => tab.id) }];
  assert.deepEqual(resolveCurrentTab(group(renamed), 'main', 'agent-session', [renamed]), { id: child, name: '任务甲' });
  const unique = describeSessionTab(renamed, [renamed], group(renamed));
  assert.equal(findVisibleTab({ treeText: '11 sortable 任务甲' }, unique, false)?.index, 11);

  const duplicate = describeSessionTab(renamed, [renamed, original], group(original, renamed));
  assert.deepEqual(duplicate, { state: 'open', name: '任务甲', count: 2, position: 1,
    titles: ['任务甲', '任务甲'], scrollOffset: 0 });
  assert.equal(describeSessionTab(original, [renamed, original], group(original, renamed)).scrollOffset, -1);
  assert.equal(findVisibleTab({ treeText: '11 sortable 任务甲\n12 sortable 任务甲' }, duplicate, true)?.index, 12);

  for (const customLabel of ['', '   ']) {
    const tab = { ...renamed, customLabel };
    assert.equal(resolveCurrentTab(group(tab), 'main', 'agent-session', [tab]).name, '原对话名');
    assert.equal(describeSessionTab(tab, [tab], group(tab)).name, '原对话名');
  }
});

function revealHarness(state, { context = 'other', terminalId = null, leaveAfterArrival = false, clickState = 'opened' } = {}) {
  const calls = [];
  const handlers = new Map();
  const location = { workspaceId: 'repo::/project', workspaceKind: 'git-worktree' };
  const workspace = { id: 'identity:wt2:local:target', projectId: 'repo',
    path: '/project', kind: 'worktree', hostId: 'local' };
  let readsAfterOpen = null;
  activate({
    panels: { handle: (name, handler) => handlers.set(name, handler) },
    host: { call: async (method, input) => {
      calls.push([method, input]);
      switch (method) {
        case 'workspace.list': return { workspaces: [workspace] };
        case 'agents.list': return { agents: [{ sessionId: child, terminalId }] };
        case 'terminal.focus': return { focused: true };
        case 'workspace.readContext':
          if (readsAfterOpen !== null && ++readsAfterOpen === 3) context = workspace.id;
          return { workspaceId: context };
        case 'workspace.open':
          readsAfterOpen = 0;
          return { opened: true };
        default: assert.fail(method);
      }
    } },
  }, {
    reader: { location: () => location },
    targetTab: () => ({ state, workspaceId: location.workspaceId, name: '目标对话' }),
    wait: async milliseconds => {
      calls.push(['wait', milliseconds]);
      if (leaveAfterArrival && context === workspace.id) context = 'other';
    },
    clickTab: async (_, __, verifyWorkspace) => {
      calls.push(['snapshot']);
      if (!await verifyWorkspace()) return { state: 'not-found' };
      calls.push(['click']);
      return { state: clickState };
    },
  });
  const handler = handlers.get('waypoint.reveal');
  return { reveal: async (input = { id: child }) => jsonResult(await handler(input)), calls, workspace };
}

test('↗ 优先聚焦对应终端，标签状态失败时仍可聚焦', async () => {
  const { reveal, calls } = revealHarness('profile-error', { terminalId: 'terminal-fixture' });
  assert.deepEqual(await reveal(), { state: 'terminal', name: '目标对话' });
  assert.deepEqual(calls.at(-1), ['terminal.focus', { terminalId: 'terminal-fixture' }]);
  assert.ok(!calls.some(([method]) => method === 'snapshot'));
});

test('↗ 跨工作区等到目标工作区生效，再读快照并核对工作区后点击', async () => {
  const { reveal, calls, workspace } = revealHarness('open');
  assert.deepEqual(await reveal(), { state: 'opened', name: '目标对话' });
  assert.deepEqual(calls[3], ['workspace.open', { workspaceId: workspace.id }]);
  assert.deepEqual(calls.slice(4), [
    ['workspace.readContext', undefined], ['wait', 200],
    ['workspace.readContext', undefined], ['wait', 200],
    ['workspace.readContext', undefined], ['wait', 400],
    ['workspace.readContext', undefined], ['snapshot'], ['workspace.readContext', undefined], ['click'],
  ]);
});

test('↗ 等待标签栏稳定期间离开目标工作区，停止读取快照和点击', async () => {
  const { reveal, calls } = revealHarness('open', { leaveAfterArrival: true });
  assert.deepEqual(await reveal(), { state: 'not-found', name: '目标对话' });
  assert.deepEqual(calls.slice(-2), [['wait', 400], ['workspace.readContext', undefined]]);
  assert.ok(!calls.some(([method]) => method === 'snapshot' || method === 'click'));
});

test('↗ 当前工作区直接点击，关闭和读取失败分别返回且不打开工作区', async () => {
  const here = revealHarness('open', { context: 'repo::/project' });
  assert.deepEqual(await here.reveal(), { state: 'opened', name: '目标对话' });
  assert.ok(!here.calls.some(([method]) => method === 'workspace.open' || method === 'wait'));
  for (const [state, expected] of [
    ['closed', 'closed'], ['profile-error', 'profile-error'], ['ambiguous', 'not-found'],
  ]) {
    const { reveal, calls } = revealHarness(state);
    assert.deepEqual(await reveal(), { state: expected, name: '目标对话' });
    assert.deepEqual(calls.map(([method]) => method), ['workspace.list', 'agents.list']);
  }
  const denied = revealHarness('open', { context: 'repo::/project', clickState: 'permission' });
  assert.deepEqual(await denied.reveal(), { state: 'permission', name: '目标对话' });
  const unconfirmed = revealHarness('open', { context: 'repo::/project', clickState: 'unconfirmed' });
  assert.deepEqual(await unconfirmed.reveal(), { state: 'unconfirmed', name: '目标对话' });
});

test('↗ 缺少目标和并发请求的响应可原样通过 JSON 桥接', async () => {
  const { reveal, calls } = revealHarness('open', { context: 'repo::/project' });
  for (const input of [{ id: 'invalid' }, null]) {
    assert.deepEqual(await reveal(input), { state: 'unavailable' });
  }
  assert.deepEqual(calls, []);
  const first = reveal();
  assert.deepEqual(await reveal(), { state: 'busy' });
  assert.deepEqual(await first, { state: 'opened', name: '目标对话' });
});

const panel = readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
const watchPanel = runInNewContext(panel.match(/<script id="refresh">([\s\S]*?)<\/script>/)[1] + '\nwatchPanel');

test('动效作用于进行中状态，减少动态效果时保留静态高亮', () => {
  const style = panel.match(/<style>([\s\S]*?)<\/style>/)[1];
  const motion = style.match(/@media \(prefers-reduced-motion: no-preference\) \{([\s\S]*?)\n\}/)[1];
  assert.match(motion, /\.round-running \.tag\.running > svg > \.running-arc/);
  assert.match(motion, /\.round-running \.step\.current\.running > \.running-flow/);
  assert.match(motion, /\.round-running \.step\.current\.running \.step-row > \.running-sweep/);
  assert.doesNotMatch(style.replace(motion, ''), /animation: waypoint-/);
  assert.match(style, /\.step\.current\.running \.step-row \{[^}]*background: linear-gradient/);
  assert.match(panel, /step\.current && step\.state === 'running'/);
});

test('刷新失败期间清空可见结果，恢复时仍使用对应对话和轮次的展开、回复与滚动状态', () => {
  const oldRound = { id: 'demo-old' };
  const newRound = { id: 'demo-new' };
  const session = { requested: 'demo-main', selected: newRound.id, rounds: [oldRound, newRound] };
  const bounds = { top: 20, bottom: 220 };
  const detail = {
    dataset: { key: 'reply:demo-dispatch' }, open: true,
    firstElementChild: { getBoundingClientRect: () => ({ top: 40, bottom: 60, height: 20 }) },
  };
  const main = { scrollTop: 100, getBoundingClientRect: () => bounds };
  const context = {
    data: session, shownRound: oldRound.id, views: new Map(),
    selections: new Map([[session.requested, { shown: oldRound.id, selected: newRound.id }]]),
    content: { parentElement: main, querySelectorAll: () => [detail] },
    render(id) {
      context.shownRound = id;
      main.scrollTop = 0;
    },
  };
  const viewFunctions = ['viewFor', 'rememberView', 'restoreScroll', 'replaceData']
    .map(name => panel.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'))[0]).join('\n');
  const { viewFor, replaceData, restoreScroll } = runInNewContext(viewFunctions +
    '\n({ viewFor, replaceData, restoreScroll })', context);
  const firstView = viewFor(session.requested, oldRound.id);
  firstView.replies.set('reply:demo-dispatch', { text: '示例回复' });

  replaceData({ rounds: [], message: '无法读取当前对话。' });
  assert.equal(context.shownRound, undefined);
  assert.equal(context.data.rounds.length, 0);
  assert.equal(firstView.settings.get('reply:demo-dispatch'), true);
  assert.equal(firstView.scrollTop, 100);

  const second = { requested: 'demo-other', selected: oldRound.id, rounds: [oldRound] };
  replaceData(second);
  assert.equal(viewFor(second.requested, oldRound.id).settings.size, 0);
  assert.equal(viewFor(second.requested, oldRound.id).replies.size, 0);
  replaceData(session);
  assert.equal(context.shownRound, oldRound.id);
  assert.equal(firstView.replies.get('reply:demo-dispatch').text, '示例回复');
  restoreScroll(firstView);
  assert.equal(main.scrollTop, 100);

  detail.firstElementChild.getBoundingClientRect = () => ({ top: 55, bottom: 75, height: 20 });
  restoreScroll(firstView);
  assert.equal(main.scrollTop, 115);
});

test('新出现的状态动画使用同一时间线，也保留其它动画的起点', () => {
  const active = { animationName: 'waypoint-arc', startTime: 0 };
  const opened = { animationName: 'waypoint-arc', startTime: null };
  const replaced = { animationName: 'waypoint-sweep', startTime: 800 };
  const other = { animationName: 'other', startTime: 200 };
  const document = { getAnimations: () => [active, opened, replaced, other] };
  const sync = runInNewContext(panel.match(/function syncStatusMotion\(\) \{[\s\S]*?\n\}/)[0] + '\nsyncStatusMotion', { document });
  sync();
  assert.deepEqual([active.startTime, opened.startTime, replaced.startTime, other.startTime], [0, 0, 0, 200]);
});

test('隐藏期间不请求，未变化时不重画，恢复可见时继续刷新', async () => {
  let visible = false;
  let requests = 0;
  let paints = 0;
  let ticks = 0;
  const timers = new Map();
  const watch = watchPanel({
    visible: () => visible,
    request: async input => {
      requests++;
      return input.revision ? { unchanged: true } : { revision: 'stable', data: {} };
    },
    apply: () => paints++,
    tick: () => ticks++,
    fail: assert.fail,
    schedule: callback => {
      const id = Symbol();
      timers.set(id, callback);
      return id;
    },
    cancel: id => timers.delete(id),
  });
  watch.visibilityChanged();
  watch.workspaceChanged('hidden-workspace');
  assert.equal(requests, 0);
  assert.equal(timers.size, 0);
  visible = true;
  await watch.visibilityChanged();
  assert.equal(requests, 1);
  assert.equal(paints, 1);
  await [...timers.values()][0]();
  assert.equal(requests, 2);
  assert.equal(paints, 1);
  assert.equal(ticks, 2);
  const pending = [...timers.values()][0];
  visible = false;
  watch.visibilityChanged();
  await pending();
  assert.equal(requests, 2);
  assert.equal(timers.size, 0);
});
