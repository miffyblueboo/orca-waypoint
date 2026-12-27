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
  for (const [step, state] of [['blocked', 'waiting'], ['triage', 'handling'], ['limit', 'handling']]) {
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

test('越过没有派工的阶段后标为跳过，回退后仍保留，未到的阶段保持未开始', () => {
  const data = example();
  const flow = data.active[0];
  const setupIds = ['demo-03', 'demo-05'];
  data.dispatches = data.dispatches.filter(row => !setupIds.includes(row.id));
  flow.history = flow.history.filter(row => !setupIds.includes(row.dispatch));
  flow.child = null;
  for (const step of ['test', 'implement']) {
    flow.step = step;
    const round = currentRound(data);
    assert.equal(at(round, 'setup').state, 'skipped');
    assert.equal(at(round, 'setup').status, '已跳过');
    assert.equal(at(round, 'cleanup').state, 'upcoming');
  }
});

test('创作流程定稿后直接收尾时，定稿完成，未派工的上传显示已跳过', () => {
  const data = example();
  data.dispatches = data.dispatches.slice(0, 1);
  const flow = data.active[0];
  Object.assign(flow, { mode: 'media', step: 'final', child: null, history: [] });
  const round = currentRound(data);
  assert.equal(at(round, 'permission').state, 'done');
  assert.equal(at(round, 'permission').count, 0);
  assert.equal(at(round, 'upload').status, '已跳过');
  flow.step = 'permission';
  assert.equal(currentRound(data).state, 'waiting');
  assert.equal(at(currentRound(data), 'permission').current, true);
  assert.equal(at(currentRound(data), 'upload').state, 'upcoming');
});

test('叫停和取消优先于等待、继续派工和收尾，零派工阶段标为未执行', () => {
  const data = example();
  const flow = data.active[0];
  for (const stage of ['cleanup', 'final', 'finish', 'purging', 'test']) {
    Object.assign(flow, { scope: 'stop', step: stage, child: {
      dispatch: 'demo-clean', kind: 'cleanup', session: 'demo-cleanup', parent: 'demo-opus', begun: true,
    } });
    const round = currentRound(data);
    assert.equal(round.state, 'stopped');
    assert.equal(round.title, stage === 'test' ? '已停下' : '已叫停，正在收尾');
    assert.equal(round.steps[round.index].status, '已停下');
    assert.equal(at(round, 'cleanup').conversations[0].attempts[0].status, '进行中');
  }
  Object.assign(flow, { scope: 'normal', cancelRequested: '取消示例任务', step: 'blocked', resume: 'test', child: null });
  const cancelled = currentRound(data);
  assert.equal(cancelled.title, '已停下');
  assert.equal(cancelled.action, undefined);
  assert.equal(at(cancelled, 'cleanup').state, 'skipped');
  assert.equal(at(cancelled, 'cleanup').status, '未执行');
});

test('子任务被手动停下时不因协调者仍在途而转动，成功交接和缺失协调记录单独处理', () => {
  const data = example();
  const flow = data.active[0];
  const terra = data.dispatches.find(row => row.id === 'demo-04');
  Object.assign(flow, { step: 'test', child: {
    dispatch: terra.id, kind: 'test', session: terra.session, begun: true,
  }, history: flow.history.filter(row => row.dispatch !== terra.id) });
  const stopped = currentRound(data);
  assert.equal(stopped.state, 'paused');
  assert.equal(at(stopped, 'test').status, '已暂停');
  assert.equal(at(stopped, 'planning').conversations[0].attempts[0].state, 'running');
  assert.equal(stopped.action, undefined);

  terra.status = 'completed';
  assert.equal(currentRound(data).state, 'running');
  flow.step = 'cleanup';
  assert.equal(currentRound(data).state, 'running');
  data.dispatches[0].status = 'completed';
  const paused = currentRound(data);
  assert.equal(paused.state, 'paused');
  flow.step = 'review';
  assert.equal(currentRound(data).state, 'paused');
  data.dispatches[0].status = undefined;
  assert.equal(currentRound(data).state, 'running');
  data.dispatches.shift();
  flow.lead = undefined;
  assert.equal(currentRound(data).state, 'running');
});

const ordinaryDispatch = (id, title, minute, status = 'completed', extra = {}) => ({
  id, title, status, creator: 'demo-main', session: 'demo-' + id, orcaRunId: 'demo-orca-run',
  created: '2026-12-01T17:00:00Z', start: Date.UTC(2026, 11, 1, 17, minute) / 1000,
  ...extra,
});
const ordinaryRound = dispatches => currentRound({ requested: 'demo-main', dispatches });

test('普通派工按实际顺序归类，长标题和未知代码可读，保留未知前缀', () => {
  const rows = [
    ordinaryDispatch('review', 'SOL: review-2', 0),
    ordinaryDispatch('dev', 'SOL · dev-0', 1),
    ordinaryDispatch('dev-again', 'DEV-2', 2),
    ordinaryDispatch('test', 'Terra / test-2', 3),
    ordinaryDispatch('revise', 'Sol—revise-1', 4),
    ordinaryDispatch('accept', 'accept-0', 5),
    ordinaryDispatch('natural', '修复测试失败', 6),
    ordinaryDispatch('long', '为演示项目准备一份覆盖常见用法和边界条件的说明，检查 `/example files/demo.md` 后更新示例段落', 7),
    ordinaryDispatch('windows', '整理 C:\\example\\note.txt 示例', 8),
    ordinaryDispatch('unknown-prefix', '示例组 · review-1', 9),
    ordinaryDispatch('unknown-code', 'Sol | draft_preview-2', 10),
    ordinaryDispatch('missing', '', 11),
    ordinaryDispatch('url', '对照说明/示例 https://example.invalid', 12),
  ];
  const round = ordinaryRound(rows.reverse());
  assert.equal(round.state, 'done');
  assert.deepEqual(round.steps.slice(0, 6).map(step => step.label), ['审查', '实现', '测试', '修改', '验收', '修复测试失败']);
  assert.equal(at(round, 'implement').count, 2);
  assert.deepEqual(at(round, 'review').actors, ['Sol', '示例组']);
  assert.match(round.steps[6].label, /…$/);
  assert.match(round.steps[6].title, /更新示例段落$/);
  assert.doesNotMatch(round.steps[6].title, /example/);
  assert.equal(round.steps[7].label, '整理 示例');
  assert.equal(round.steps[8].label, 'draft preview');
  assert.equal(round.steps[9].label, '未命名任务');
  assert.equal(round.steps[10].title, '对照说明/示例 https://example.invalid');
  assert.equal(round.steps.some(step => ['skipped', 'upcoming'].includes(step.state)), false);
});

test('普通派工支持任意点分前缀和常见 AI 的其他分隔写法，保留自然标题', () => {
  const round = ordinaryRound([
    ordinaryDispatch('claude', 'CLAUDE · implement', 0),
    ordinaryDispatch('codex', 'codex - test-2', 1),
    ordinaryDispatch('sol', 'SOL-UI · implement-1', 2),
    ordinaryDispatch('worker', 'worker-1 · review', 3),
    ordinaryDispatch('bracket', '[Gemini] research', 4),
    ordinaryDispatch('colon', 'Cursor-UI: deploy', 5),
    ordinaryDispatch('unknown', 'worker-1 · format_check-2', 6),
    ordinaryDispatch('natural', '接口 · 分页优化', 7),
    ordinaryDispatch('natural-colon', '模块：review', 8),
    ordinaryDispatch('modeled', 'Claude · docs', 9, 'completed', { model: 'gpt-5-codex' }),
    ordinaryDispatch('compact', 'SOL-2-fix', 10),
    ordinaryDispatch('assigned', 'accept', 11, 'completed', { role: 'CODEX' }),
  ]);
  assert.deepEqual(round.steps.map(step => [step.label, step.actors]), [
    ['实现', ['Claude', 'Sol']],
    ['测试', ['Codex']],
    ['审查', ['worker-1']],
    ['调研', ['Gemini']],
    ['部署', ['Cursor']],
    ['format check', ['worker-1']],
    ['接口 · 分页优化', ['未知 AI']],
    ['模块：review', ['未知 AI']],
    ['文档', ['Codex']],
    ['修改', ['Sol']],
    ['验收', ['Codex']],
  ]);
  assert.equal(at(round, 'type:format_check').title, 'worker-1 · format_check-2');
});

test('普通根派工按派出方、Orca run 和时间窗口归轮，轮 ID 保留首个根派工', () => {
  const first = ordinaryDispatch('first', 'research', 0, 'completed', { end: Date.UTC(2026, 11, 1, 17, 40) / 1000 });
  const rows = [
    first,
    ordinaryDispatch('during', 'dev', 35),
    ordinaryDispatch('boundary', 'docs', 70, 'completed', { end: Date.UTC(2026, 11, 1, 18, 15) / 1000 }),
    ordinaryDispatch('different-run', 'test', 72, 'completed', { orcaRunId: 'demo-orca-other' }),
    ordinaryDispatch('different-captain', 'test', 73, 'completed', { creator: 'demo-other-main' }),
    ordinaryDispatch('later', 'accept', 106),
  ];
  const data = { requested: 'demo-main', dispatches: rows };
  const summary = summarize(data);
  assert.deepEqual(summary.rounds.map(round => round.id), ['first', 'different-run', 'later']);
  assert.deepEqual(summary.rounds[0].steps.map(step => step.label), ['调研', '实现', '文档']);
  assert.equal(summary.selected, 'later');
  assert.equal(summarize({ ...data, requested: 'demo-boundary' }).selected, 'first');
});

test('普通派工用最近在途子步骤，协调者单独在途时按最近子任务状态处理', () => {
  const lead = ordinaryDispatch('coord', 'CLAUDE · coordinate', 0, 'dispatched');
  const owner = { creator: lead.session, parentId: lead.id };
  const dev = ordinaryDispatch('dev', 'dev', 1, 'dispatched', owner);
  const testJob = ordinaryDispatch('test', 'test', 2, 'pending', owner);
  const docs = ordinaryDispatch('docs', 'docs', 3, 'completed', owner);
  const rows = [lead, dev, testJob, docs];
  let round = ordinaryRound(rows);
  assert.deepEqual([round.state, round.index, round.steps.length, round.title], ['running', 2, 4, '正在测试']);
  assert.equal(round.coordinator.actor, 'Claude');
  assert.equal(at(round, 'test').current, true);
  assert.equal(at(round, 'coordinate').current, undefined);

  dev.status = testJob.status = 'completed';
  round = ordinaryRound(rows);
  assert.equal(round.title, '协调者正在跟进这一步');
  assert.equal(at(round, 'docs').current, true);
  docs.status = 'failed';
  assert.equal(ordinaryRound(rows).state, 'paused');
  docs.status = 'unrecognized';
  assert.equal(ordinaryRound(rows).state, 'unknown');
  lead.status = 'completed';
  docs.status = 'failed';
  assert.equal(ordinaryRound(rows).title, '已结束，文档没完成');
});

test('单项执行和上传的派工被停下后显示已暂停，缺少派工库记录时仍可显示派工在途', () => {
  for (const step of ['single', 'upload']) {
    const row = ordinaryDispatch('direct', 'SOL · ' + step, 1, 'failed', { runId: 'demo-direct' });
    const flow = { id: row.runId, captain: row.creator, mode: 'single', step };
    const data = { requested: row.creator, active: [flow], dispatches: [] };
    assert.equal(currentRound(data).state, 'running');

    flow.child = { dispatch: row.id, kind: step, session: row.session, begun: true };
    assert.equal(currentRound(data).state, 'running');

    data.dispatches.push(row);
    const stopped = currentRound(data);
    assert.equal(stopped.coordinator, null);
    assert.deepEqual([stopped.state, stopped.title, stopped.index], ['paused', '已暂停', 0]);
    assert.equal(at(stopped, 'single').status, '已暂停');
    assert.equal(at(stopped, 'single').conversations[0].attempts[0].state, 'incomplete');
  }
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
