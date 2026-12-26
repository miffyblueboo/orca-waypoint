import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { matchWorkspace, profileWorkspaceId, resolveCurrentTab } from '../src/current-session.mjs';
import activate, { snapshotReader } from '../src/worker.mjs';

const captain = '11111111-1111-4111-8111-111111111111';
const child = '22222222-2222-4222-8222-222222222222';
const tabId = id => 'structured-agent-session-' + id;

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
  assert.equal(matchWorkspace(location, [remote, local]), local);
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
  const first = worker.snapshot('workspace');
  assert.equal(first.data.requested, captain);
  assert.equal(first.data.rounds[0].steps[0].conversations[0].attempts[0].reply, null);
  assert.deepEqual(worker.window('one'), { session: child, start: Date.UTC(2026, 11, 26), until: Infinity });
  assert.deepEqual(worker.snapshot('workspace', first.revision), { unchanged: true });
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

test('↗ 优先聚焦对应终端，结构化对话走目标工作区并返回实际标签名', async () => {
  const calls = [];
  const handlers = new Map();
  let terminalId = 'terminal-fixture';
  const workspace = { id: 'wt2:local:target', path: '/project', kind: 'worktree', hostId: 'local' };
  activate({
    panels: { handle: (name, handler) => handlers.set(name, handler) },
    host: { call: async (method, input) => {
      calls.push([method, input]);
      switch (method) {
        case 'workspace.list': return { workspaces: [workspace] };
        case 'agents.list': return { agents: [{ sessionId: child, terminalId }] };
        case 'terminal.focus': return { focused: true };
        case 'workspace.readContext': return { workspaceId: 'other' };
        case 'workspace.open': return { opened: true };
        default: throw new Error(method);
      }
    } },
  }, {
    reader: { location: () => ({ workspaceId: 'repo::/project', workspaceKind: 'git-worktree' }) },
    targetTab: () => ({ name: '目标对话' }),
  });
  const reveal = handlers.get('waypoint.reveal');
  assert.deepEqual(await reveal({ id: child }), { state: 'terminal', name: '目标对话' });
  assert.deepEqual(calls.at(-1), ['terminal.focus', { terminalId }]);
  terminalId = null;
  assert.deepEqual(await reveal({ id: child }), { state: 'workspace', name: '目标对话' });
  assert.deepEqual(calls.at(-1), ['workspace.open', { workspaceId: workspace.id }]);
});

const panel = readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
const watchPanel = runInNewContext(panel.match(/<script id="refresh">([\s\S]*?)<\/script>/)[1] + '\nwatchPanel');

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
