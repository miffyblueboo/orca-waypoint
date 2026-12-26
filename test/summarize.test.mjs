import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { summarize, timestamp } from '../src/summarize.mjs';

const example = () => JSON.parse(readFileSync(new URL('./fixtures/flow.json', import.meta.url), 'utf8'));
const currentRound = data => {
  const result = summarize(data);
  return result.rounds.find(round => round.id === result.selected);
};
const at = (round, name) => round.steps.find(step => step.key === name);

test('回退以 active.step 为准，准备派工合并且去重', () => {
  const data = example();
  const round = currentRound(data);
  assert.equal(round.index, 2);
  assert.equal(round.title, '正在准备环境');
  assert.equal(at(round, 'setup').count, 2);
  assert.equal(at(round, 'test').state, 'incomplete');
  assert.deepEqual(round.steps.map(step => step.key), ['planning', 'implement', 'setup', 'test', 'cleanup']);
  assert.equal(at(round, 'cleanup').state, 'upcoming');
  const planning = at(round, 'planning');
  assert.equal(planning.state, 'done');
  assert.equal(planning.current, undefined);
  assert.equal(planning.conversations[0].attempts[0].state, 'running');

  data.active[0].step = 'planning';
  const currentPlanning = at(currentRound(data), 'planning');
  assert.equal(currentPlanning.current, true);
  assert.equal(currentPlanning.state, 'running');
});

test('并行 prepare 在写代码时归入准备环境，batch.peers 只追加缺失的派工', () => {
  const data = example();
  data.active[0].step = 'implement';
  data.active[0].batch = { peers: { env: data.active[0].child, fresh: {
    dispatch: 'demo-extra', kind: 'prepare', created: '2026-12-01 17:19:00', parent: 'demo-opus', session: 'demo-fresh',
  } } };
  data.active[0].child = null;
  const round = currentRound(data);
  assert.equal(at(round, 'implement').current, true);
  assert.equal(at(round, 'setup').count, 3);
  assert.equal(at(round, 'setup').conversations[0].attempts[0].id, 'demo-extra');
  assert.equal(at(round, 'setup').conversations[0].attempts[0].status, '进行中');
});

test('步骤内先列进行中的对话，同状态按最近派工倒序，对话编号仍按首次出现', () => {
  const data = example();
  data.dispatches.push({
    ...data.dispatches[2], id: 'demo-06', session: 'demo-later',
    start: '2026-12-01 17:19:00', end: '2026-12-01T17:20:00Z',
  });
  const { conversations } = at(currentRound(data), 'setup');
  assert.deepEqual(conversations.map(chat => [chat.id, chat.number]), [
    ['demo-env', 3], ['demo-later', 4], ['demo-sol', 1],
  ]);
  assert.deepEqual(conversations.map(chat => chat.attempts[0].duration), [180_000, 60_000, 120_000]);
  assert.equal(conversations[0].attempts[0].end, null);

  data.now = '2026-12-01T17:17:00Z';
  assert.equal(at(currentRound(data), 'setup').conversations[0].attempts[0].duration, null);
});

test('测试最后一次失败时整轮和测试均不判为完成', () => {
  const data = example();
  data.active = [];
  data.dispatches[0].status = 'completed';
  data.dispatches.at(-1).status = 'completed';
  data.dispatches.splice(3, 0, {
    ...data.dispatches[3], id: 'demo-test-previous', start: '2026-12-01 17:13:00', status: 'completed',
  });
  const round = currentRound(data);
  assert.equal(round.state, 'incomplete');
  assert.equal(round.title, '已结束，测试没完成');
  assert.equal(at(round, 'test').count, 2);
  assert.equal(at(round, 'test').state, 'incomplete');
  assert.equal(at(round, 'cleanup'), undefined);
});

test('没完成的派工只展示原因正文，收件指令和未知 JSON 保留回复原文入口', () => {
  const data = example();
  const dispatch = data.dispatches.find(row => row.id === 'demo-04');
  const reply = data.replies['demo-terra'][0].text;
  const report = body => JSON.stringify({ provenance: 'worker_report', dispatch_id: 'demo-04', body });
  const explanation = '  共享日历缺少读取权限。\n\n等待测试账号。  ';
  const cases = [
    [report(explanation), explanation],
    [report('已尝试 flow.py collect，仍缺少验收报告。'), '已尝试 flow.py collect，仍缺少验收报告。'],
    [report('先执行 python3 -B /tmp/workflow/flow.py collect /tmp/run，以核验结果为准。'), null],
    [report('仅执行 python3 -B /tmp/workflow/flow.py collect /tmp/run token 。尚有同批任务时按 collect 提示处理。'), null],
    [report('flow.py collect /tmp/run'), null],
    [report('  '), null],
    [report(undefined), null],
    [report({ description: '未知正文格式' }), null],
    ['没有收到测试账号。', '没有收到测试账号。'],
    ['{"provenance":"other","body":"内部信息"}', null],
    ['[{"body":"内部信息"}]', null],
    ['  {"provenance":"worker_report","body":', null],
  ];
  for (const [reason, shown] of cases) {
    dispatch.reason = reason;
    const attempt = at(currentRound(data), 'test').conversations[0].attempts[0];
    assert.equal(attempt.reason, shown, reason);
    assert.equal(attempt.reply, reply);
  }
});

test('同 run 重接合并，同一个对话号码跨步骤保持一致，旧子对话回到所属轮', () => {
  const data = example();
  const original = data.dispatches[0];
  data.dispatches.push(
    { ...original, id: 'demo-reconnect', session: 'demo-coord-2', start: '2026-12-01 18:00:00' },
    { ...original, id: 'demo-new-run', runId: 'demo-round-2', session: 'demo-coord-3', start: '2026-12-02 17:00:00' },
    { ...data.dispatches[1], id: 'demo-new-job', runId: null, parentId: 'demo-reconnect', creator: 'demo-coord-2', session: 'demo-sol-2', start: '2026-12-01 18:02:00' },
  );
  assert.equal(summarize(data).selected, 'demo-round-2');
  data.requested = 'demo-sol';
  const result = summarize(data);
  assert.equal(result.selected, 'demo-round');
  assert.equal(result.rounds.length, 2);
  const round = result.rounds[0];
  assert.equal(at(round, 'planning').count, 2);
  assert.equal(at(round, 'implement').count, 2);
  const viewedInImplementation = at(round, 'implement').conversations.find(chat => chat.viewed);
  const viewedInSetup = at(round, 'setup').conversations.find(chat => chat.viewed);
  assert.equal(viewedInImplementation.id, data.requested);
  assert.equal(viewedInImplementation.number, viewedInSetup.number);
});

test('blocked 和 triage 保留原步骤，只有 blocked 提醒用户回复', () => {
  const data = example();
  for (const [step, state] of [['blocked', 'waiting'], ['triage', 'running'], ['limit', 'running']]) {
    Object.assign(data.active[0], { step, resume: 'test' });
    const round = currentRound(data);
    assert.equal(round.state, state);
    assert.equal(at(round, 'test').current, true);
    assert.equal(round.action, step === 'blocked' ? 'Terra 在等你回复' : undefined);
    assert.equal(round.title, step === 'blocked' ? '停在测试' : '遇到问题，正在处理');
  }
  data.active[0].resume = 'cleanup';
  data.active[0].step = 'blocked';
  assert.equal(currentRound(data).action, 'Opus 在等你回复');
});

test('回复窗口排除派工前和下一次派工开始的正文，保留最后一条完整原文', () => {
  const data = example();
  const verbatim = '   完整开头\n\n完整结尾 </script>   ';
  data.replies['demo-sol'] = [
    { at: '2026-12-01T17:10:00Z', text: '下一次派工开头' },
    { at: '2026-12-01T17:09:59Z', text: verbatim },
    { at: '2026-12-01T17:02:59Z', text: '属于之前的回复' },
  ];
  const round = currentRound(data);
  assert.equal(at(round, 'implement').conversations[0].attempts[0].reply, verbatim);
  assert.equal(at(round, 'setup').conversations.find(chat => chat.id === 'demo-sol').attempts[0].reply, '下一次派工开头');
  assert.equal(at(round, 'setup').conversations.find(chat => chat.id === 'demo-env').attempts[0].reply, null);
  data.boundaries = [{ id: 'outside', session: 'demo-sol', start: '2026-12-01 17:09:59' }];
  assert.equal(at(currentRound(data), 'implement').conversations[0].attempts[0].reply, null);
  assert.equal(timestamp('2026-12-01 17:03:00'), Date.UTC(2026, 11, 1, 17, 3, 0));
});

test('单项、创作、未知值和空数据都可以展示', () => {
  const data = example();
  Object.assign(data.active[0], { mode: 'media', step: 'permission' });
  assert.equal(currentRound(data).state, 'waiting');
  assert.equal(at(currentRound(data), 'permission').current, true);
  Object.assign(data.active[0], { mode: 'single', step: 'implement' });
  assert.deepEqual(currentRound(data).steps.map(step => step.label), ['执行']);
  Object.assign(data.active[0], { mode: 'dev', step: 'later-step' });
  assert.equal(currentRound(data).title, 'later-step');
  data.dispatches.at(-1).status = 'later-status';
  assert.equal(at(currentRound(data), 'setup').conversations[0].attempts[0].status, 'later-status');
  assert.equal(summarize({ requested: 'missing' }).message, '这个对话没有派出任务。');
  assert.equal(summarize({ error: '派工数据库不存在。' }).message, '派工数据库不存在。');
});

test('同一对话有两个秒级开始时间相同的派工时，只给后一次归入回复', () => {
  const data = example();
  data.dispatches[1].sequence = 10;
  data.dispatches[2].sequence = 11;
  data.dispatches[1].start = data.dispatches[2].start;
  const round = currentRound(data);
  assert.equal(at(round, 'implement').conversations[0].attempts[0].reply, null);
  assert.equal(at(round, 'setup').conversations.find(chat => chat.id === 'demo-sol').attempts[0].reply, '预览环境已启动，可以开始验收。');
});


test('子对话从 01 编号，协调者不占号，跨步骤复用号码', () => {
  const round = currentRound(example());
  assert.equal(round.coordinator.number, null);
  assert.equal(at(round, 'planning').conversations[0].number, null);
  const numbers = new Set(round.steps.flatMap(step => step.conversations.map(chat => chat.number)).filter(Boolean));
  assert.deepEqual([...numbers].sort((a, b) => a - b), [1, 2, 3]);
  assert.equal(Math.max(...numbers), round.conversationCount);
});
