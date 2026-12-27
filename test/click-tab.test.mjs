import assert from 'node:assert/strict';
import test from 'node:test';
import { cliEnvironment, createClickTab, findVisibleTab, orcaExecutable } from '../src/click-tab.mjs';

function tab(name, titles = [name], position = 0) {
  return { state: 'open', name, count: titles.filter(title => title === name).length, position, titles };
}

const snapshot = treeText => ({ treeText, window: { id: 12 } });
const observation = treeText => ({ ok: true, result: { snapshot: snapshot(treeText) } });
const confirmed = { isTargetActive: () => true };
const duplicate = tab('任务甲', ['任务甲', '任务乙', '任务甲'], 1);
const order = `10 text 任务甲
11 outline row 任务甲
12 sortable 任务甲 关闭选项卡 任务甲
13 sortable 任务乙 Close tab 任务乙
14 sortable 工作中 任务甲 关闭选项卡 任务甲
15 button 打开「任务甲」`;

test('只读 sortable 标签，同名按布局序位选择，数量变化或顺序不一致时不选', () => {
  assert.equal(findVisibleTab(snapshot(order), duplicate, true)?.index, 14);
  assert.equal(findVisibleTab(snapshot(order.replace(/^14.*$/m, '')), duplicate, true), null);
  assert.equal(findVisibleTab(snapshot(order.replace('13 sortable 任务乙 Close tab 任务乙', '13 sortable 任务丙')),
    duplicate, true), null);
  assert.equal(findVisibleTab({ ...snapshot(order), disabledElementIndexes: [14] }, duplicate, true), null);
});

test('能识别省略号和关闭按钮标签，不把相似标题、状态前缀或正文当成目标', () => {
  const target = tab('项目回顾与结果');
  assert.equal(findVisibleTab(snapshot('18 sortable 未读的智能体完成 项目回顾与结果 关闭选项卡 项目回顾与结果'),
    target, false)?.index, 18);
  assert.equal(findVisibleTab(snapshot('18 sortable 新状态 任意内容 项目回顾… Close tab 项目回顾与结果'),
    target, false)?.index, 18);
  assert.equal(findVisibleTab(snapshot('18 sortable 新状态 假项目回顾与结果 Close tab 项目回顾与结果'),
    target, true), null);
  assert.equal(findVisibleTab(snapshot('18 sortable 未读 项目回顾… Close tab 项目回顾…'), target, true)?.index, 18);
  assert.equal(findVisibleTab(snapshot('18 sortable 项目回顾...'), target, true)?.index, 18);
  assert.equal(findVisibleTab(snapshot('18 sortable 项目回顾'), target, true), null);
  assert.equal(findVisibleTab(snapshot('18 text 项目回顾与结果'), target, true), null);
  assert.equal(findVisibleTab(snapshot('18 sortable 项目回顾与结果补充'), target, true), null);
  assert.equal(findVisibleTab(snapshot('18 sortable 项目回顾与结果 Close tab 项目回顾与结果'), target, true)?.index, 18);
  assert.equal(findVisibleTab(snapshot('18 sortable 未读 项目回顾与结果 Close tab 未读 项目回顾与结果'),
    target, true), null);
  const collision = tab('项目回顾与结果', ['项目回顾与结果', '项目回顾与计划']);
  assert.equal(findVisibleTab(snapshot('18 sortable 项目回顾…\n19 sortable 项目回顾与计划'), collision, true), null);
});

test('标题查询无结果时缩短并读取完整标签栏，用最后快照的元素编号点击', async () => {
  const target = tab('项目回顾与结果');
  const calls = [];
  const click = createClickTab({ run: async args => {
    calls.push(args);
    const q = args.find(arg => arg.startsWith('--query='));
    if (q === '--query=项目回顾与结果') return observation('32 text 项目回顾与结果');
    if (q === '--query=项目回顾') return observation('34 sortable 项目回…');
    if (q === '--query=sortable') return observation('42 sortable 项目回顾…');
    return { ok: true };
  } });
  assert.deepEqual(await click(target, assert.fail, async () => true, confirmed), { state: 'opened' });
  assert.deepEqual(calls.slice(0, 3).map(args => args.at(-1)),
    ['--query=项目回顾与结果', '--query=项目回顾', '--query=sortable']);
  assert.deepEqual(calls[3].slice(-4), ['--window-id', '12', '--element-index', '42']);
  assert.equal(new Set(calls.map(args => args[args.indexOf('--session') + 1])).size, 1);
});

test('同名数量不一致时两边重读，仍无法确认就全程不点', async () => {
  const target = tab('任务甲', ['任务甲', '任务甲'], 1);
  for (const catchesUp of [true, false]) {
    const methods = [];
    let refreshes = 0;
    const click = createClickTab({ wait: async () => {}, run: async args => {
      methods.push(args[1]);
      return args[1] === 'click' ? { ok: true } : observation('50 sortable 任务甲');
    } });
    const result = await click(target, () => {
      refreshes++;
      return catchesUp ? tab('任务甲') : target;
    }, async () => true, confirmed);
    assert.ok(refreshes > 0);
    assert.equal(result.state, catchesUp ? 'opened' : 'not-found');
    assert.equal(methods.includes('click'), catchesUp);
  }
});

test('点击前工作区发生变化就取消', async () => {
  const click = createClickTab({ run: async args => {
    assert.equal(args[1], 'get-app-state');
    return observation('51 sortable 任务甲');
  } });
  assert.deepEqual(await click(tab('任务甲'), assert.fail, async () => false, confirmed), { state: 'not-found' });
});

test('没有辅助功能权限时说明原因，读取及点击错误都不会打开系统设置', async () => {
  const denied = { ok: false, error: { message: 'Accessibility permission is required for Orca Computer Use.' } };
  for (const when of ['get-app-state', 'click']) {
    const click = createClickTab({ run: async args => {
      assert.ok(!args.includes('permissions'));
      return args[1] === when ? denied : observation('33 sortable 任务甲');
    } });
    assert.deepEqual(await click(tab('任务甲'), assert.fail, async () => true, confirmed), { state: 'permission' });
  }
});

test('只有 CLI 明确拒绝省略号标题时才在同窗口用新快照重试一次', async () => {
  const errors = [
    ["this button's title ends in an ellipsis; nothing was sent. Retry with --restore-window.", true],
    ['Background click failed. Ask before retrying with --restore-window.', false],
  ];
  for (const [message, retry] of errors) {
    const target = tab('项目回顾与结果');
    let reads = 0;
    const clicks = [];
    const click = createClickTab({ run: async args => {
      if (args[1] === 'get-app-state') return observation(++reads >= 3 ? `${reads} sortable 项目回顾…` : '');
      clicks.push(args.slice(-5));
      return clicks.length === 1 ? { ok: false, error: { message } } : { ok: true };
    } });
    assert.equal((await click(target, assert.fail, async () => true, confirmed)).state, retry ? 'opened' : 'not-found');
    assert.equal(clicks.length, retry ? 2 : 1);
    if (retry) assert.deepEqual(clicks[1], ['--window-id', '12', '--element-index', '4', '--restore-window']);
  }
});

test('后台确认有延迟时尽早完成，不滚动也不重按', async () => {
  const actions = [];
  let elapsed = 0;
  const click = createClickTab({
    wait: async ms => { elapsed += ms; },
    run: async args => {
      actions.push(args[1]);
      return args[1] === 'get-app-state' ? observation('31 sortable 任务甲') : { ok: true };
    },
  });
  assert.deepEqual(await click(tab('任务甲'), assert.fail, async () => true, {
    isTargetActive: () => elapsed >= 1000,
  }), { state: 'opened' });
  assert.equal(elapsed, 1000);
  assert.deepEqual(actions, ['get-app-state', 'click']);
});

test('AXPress 后未落盘时滚动同一标签栏，再用新的元素编号点击并核实', async () => {
  const target = { ...tab('首个对话', ['首个对话', '末尾对话']), scrollOffset: -8 };
  const tree = (index, strip) => `1 standard window
  2 container
    8 button 向左滚动标签页
    ${strip} container
      ${index} sortable 首个对话
      ${index + 1} sortable 末尾对话
    9 button (disabled) 向右滚动标签页`;
  for (const land of [true, false]) {
    const actions = [];
    let scrolled = false;
    let clicked = 0;
    let elapsed = 0;
    const click = createClickTab({
      wait: async ms => { elapsed += ms; },
      run: async args => {
        actions.push(args);
        if (args[1] === 'get-app-state') return observation(scrolled ? tree(51, 20) : tree(31, 10));
        if (args[1] === 'scroll') scrolled = true;
        if (args[1] === 'click') clicked++;
        return { ok: true, result: { action: { verification: { state: 'unverified' } } } };
      },
    });
    const result = await click(target, () => target, async () => true, {
      isTargetActive: () => land && clicked === 2 && elapsed >= 6500,
    });
    assert.deepEqual(result, { state: land ? 'opened' : 'unconfirmed' });
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    assert.equal(elapsed, land ? 6500 : 12000);
    const steps = actions.filter(args => args[1] !== 'get-app-state');
    assert.deepEqual(steps.map(args => args[1]), ['click', 'scroll', 'click']);
    assert.deepEqual(steps[0].slice(-2), ['--element-index', '31']);
    assert.deepEqual(steps[1].slice(-6), ['--element-index', '10', '--direction', 'left', '--pages', '2']);
    assert.deepEqual(steps[2].slice(-2), ['--element-index', '51']);
    assert.ok(steps.every(args => !args.includes('--restore-window')));
  }
});

test('取消或离开目标工作区后，不滚动也不重按', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController();
    const actions = [];
    let activeWorkspace = true;
    const click = createClickTab({
      wait: async () => {
        if (abort) controller.abort();
        else activeWorkspace = false;
      },
      run: async args => {
        actions.push(args[1]);
        return args[1] === 'get-app-state' ? observation('31 sortable 任务甲') : { ok: true };
      },
    });
    assert.deepEqual(await click(tab('任务甲'), assert.fail, async () => activeWorkspace, {
      isTargetActive: () => false, signal: controller.signal,
    }), { state: 'unconfirmed' });
    assert.deepEqual(actions, ['get-app-state', 'click']);
  }
});

test('CLI 清理结构化会话环境，配置命令名可以从 PATH 解析', () => {
  const env = {
    PATH: '/usr/bin:/bin', ORCA_CLI_COMMAND: 'env', ORCA_AGENT_SESSION_ID: 'fixture',
    ORCA_AGENT_SESSION_TOOL_TOKEN: 'fixture', ORCA_STRUCTURED_SESSION: 'fixture',
    ORCA_SHARED_TOOL_PROCESS_PROVIDER: 'fixture',
  };
  assert.deepEqual(cliEnvironment(env), { PATH: env.PATH, ORCA_CLI_COMMAND: 'env' });
  assert.equal(orcaExecutable(env), '/usr/bin/env');
});
