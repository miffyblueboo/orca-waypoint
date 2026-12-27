import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { tabTitle } from './current-session.mjs';

const app = 'com.stablyai.orca';

export function cliEnvironment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    key !== 'ORCA_STRUCTURED_SESSION' && key !== 'ORCA_SHARED_TOOL_PROCESS_PROVIDER' &&
    !key.startsWith('ORCA_AGENT_SESSION_')));
}

export function orcaExecutable(env = process.env) {
  const command = env.ORCA_CLI_COMMAND?.trim();
  const configured = !command ? [] : command.includes('/') ? [resolve(command)]
    : (env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => resolve(dir, command));
  return [...configured, '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/usr/local/bin/orca', '/opt/homebrew/bin/orca'].find(path => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

function runOrca(args, signal) {
  const executable = orcaExecutable();
  if (!executable) return Promise.resolve({ ok: false });
  return new Promise(resolve => {
    execFile(executable, args, {
      cwd: tmpdir(), env: cliEnvironment(), signal, timeout: 5000, maxBuffer: 2 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      try {
        const data = JSON.parse(stdout);
        if (data?.ok === false || (!error && data?.ok === true)) return resolve(data);
      } catch {
        // Some CLI failures only have a plain-text diagnostic.
      }
      resolve({ ok: false, error: { message: stderr || error?.message } });
    });
  });
}

const status = /^(?:(?:未读的代理完成|工作中|已完成|完成|未读|等待中|运行中|待处理|Working|Done|Unread)\s+)+/iu;
const ellipsis = /(?:…|\.\.\.)$/u;

function matchesTitle(visible, title) {
  if (!visible || !title) return false;
  if (visible === title) return true;
  const prefix = visible.replace(ellipsis, '').trimEnd();
  return ellipsis.test(visible) && !!prefix && title.startsWith(prefix);
}

function visibleTitle(label) {
  for (const marker of label.matchAll(/(?:^|\s)(?:关闭选项卡|Close tab)\s+/giu)) {
    const left = label.slice(0, marker.index).trim();
    const right = label.slice(marker.index + marker[0].length).trim();
    const starts = [0, ...Array.from(left.matchAll(/ /gu), match => match.index + 1)];
    if (!left || starts.map(start => left.slice(start)).some(title =>
      matchesTitle(title, right) || matchesTitle(right, title))) return { title: right, fromClose: true };
  }
  return { title: label.replace(/\s+(?:关闭选项卡|Close tab)$/iu, ''), fromClose: false };
}

export function findVisibleTab(snapshot, target, entireTabBar) {
  const entries = [];
  for (const line of snapshot.treeText.split('\n')) {
    const row = line.match(/^\s*(\d+)\s+sortable\s+(.+)$/u);
    if (row) entries.push({ index: Number(row[1]), ...visibleTitle(tabTitle(row[2])) });
  }
  const compatible = ({ title, fromClose }, expected) => matchesTitle(title, expected) ||
    (!fromClose && matchesTitle(title.replace(status, ''), expected));
  const candidates = entries.filter(entry => compatible(entry, target.name));
  if (candidates.length !== target.count) return null;

  // Check the surrounding tabs when the result depends on order or a visible prefix.
  const needsRoster = target.count > 1 || candidates.some(entry => entry.title !== target.name);
  if (needsRoster && entireTabBar) {
    if (entries.length !== target.titles.length ||
      entries.some((entry, index) => !compatible(entry, target.titles[index]))) return null;
  }
  if (needsRoster && !entireTabBar) return null;

  const chosen = candidates[target.position];
  if (!chosen || snapshot.disabledElementIndexes?.includes(chosen.index)) return null;
  // A prefix shared by different titles cannot identify a particular conversation.
  if (target.titles.some(title => title !== target.name && compatible(chosen, title))) return null;
  return chosen;
}

function scrollTabStrip(snapshot, candidate, tab) {
  const rows = snapshot.treeText.split('\n').flatMap(line => {
    const row = line.match(/^(\s*)(\d+)\s+(.+)$/u);
    return row ? [{ depth: row[1].length, index: Number(row[2]), label: row[3] }] : [];
  });
  const at = rows.findIndex(row => row.index === candidate.index);
  if (at < 0) return null;
  const parent = rows.slice(0, at).findLastIndex(row => row.depth < rows[at].depth);
  if (parent < 0 || !/^(?:container|scroll area)(?:\s|$)/iu.test(rows[parent].label)) return null;

  const strip = rows[parent];
  const wrapper = rows.slice(0, parent).findLast(row => row.depth < strip.depth);
  const sides = [];
  if (wrapper) {
    for (const row of rows.slice(rows.indexOf(wrapper) + 1)) {
      if (row.depth <= wrapper.depth) break;
      if (row.depth !== strip.depth || snapshot.disabledElementIndexes?.includes(row.index)) continue;
      if (/^button (?:向左滚动标签页|Scroll tabs left)$/iu.test(row.label)) sides.push('left');
      if (/^button (?:向右滚动标签页|Scroll tabs right)$/iu.test(row.label)) sides.push('right');
    }
  }
  const direction = sides.length === 1 ? sides[0] :
    tab.scrollOffset < 0 ? 'left' : tab.scrollOffset > 0 ? 'right' : null;
  if (!direction) return null;
  return { index: strip.index, direction, pages: Math.min(3, Math.max(1, Math.ceil(Math.abs(tab.scrollOffset) / 4))) };
}

function diagnostic(response) {
  return typeof response.error === 'string' ? response.error : response.error?.message ?? '';
}

function missingAccessibility(response) {
  return /accessibility (?:permission|access) (?:is required|denied|not granted|not authorized)|辅助功能[^\n]*权限/iu
    .test(diagnostic(response));
}

const noTab = { state: 'not-found' };
const unconfirmed = { state: 'unconfirmed' };
const opened = { state: 'opened' };
const permission = { state: 'permission' };

export function createClickTab({ run = runOrca, wait = delay } = {}) {
  return async function clickTab(initial, refresh, verifyWorkspace, {
    isTargetActive, signal = AbortSignal.timeout(17000),
  }) {
    const base = ['--app', app, '--environment', 'local', '--session', randomUUID(), '--no-screenshot', '--json'];
    let window;
    const command = args => signal.aborted ? { ok: false } : run(args, signal);
    const inWorkspace = async () => !signal.aborted && await verifyWorkspace() && !signal.aborted;
    const pause = async ms => {
      try {
        await wait(ms, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    };
    const read = async query => {
      const response = await command(['computer', 'get-app-state', ...base, ...(window ?? []),
        ...(query ? ['--query=' + query] : [])]);
      const snapshot = response.result?.snapshot;
      if (!response.ok || typeof snapshot?.treeText !== 'string' || snapshot.window?.id == null) {
        return { state: missingAccessibility(response) ? 'permission' : 'not-found' };
      }
      if (window && window[1] !== String(snapshot.window.id)) return noTab;
      window ??= ['--window-id', String(snapshot.window.id)];
      return { snapshot };
    };
    const click = (index, restore) => command(['computer', 'click', ...base, ...window,
      '--element-index', String(index), ...(restore ? ['--restore-window'] : [])]);

    async function confirm() {
      // Orca can acknowledge AXPress before the selected tab is persisted.
      for (let elapsed = 0; elapsed <= 6000 && !signal.aborted; elapsed += 250) {
        if (isTargetActive()) return inWorkspace();
        if (elapsed < 6000) await pause(250);
      }
      return false;
    }

    async function retryAfterScroll() {
      if (!await inWorkspace()) return unconfirmed;
      const tab = refresh();
      if (tab.state === 'closed') return { state: 'closed' };
      if (tab.state !== 'open') return unconfirmed;
      const before = await read();
      if (!before.snapshot) return before.state === 'permission' ? before : unconfirmed;
      const candidate = findVisibleTab(before.snapshot, tab, true);
      const scroll = candidate && scrollTabStrip(before.snapshot, candidate, tab);
      if (!await inWorkspace()) return unconfirmed;
      if (isTargetActive()) return opened;
      if (!scroll) return unconfirmed;
      const moved = await command(['computer', 'scroll', ...base, ...window, '--element-index',
        String(scroll.index), '--direction', scroll.direction, '--pages', String(scroll.pages)]);
      if (!moved.ok) return missingAccessibility(moved) ? permission : unconfirmed;

      const after = await read('sortable');
      if (!after.snapshot) return after.state === 'permission' ? after : unconfirmed;
      const updated = refresh();
      if (updated.state === 'closed') return { state: 'closed' };
      const next = updated.state === 'open' && findVisibleTab(after.snapshot, updated, true);
      if (!next || !await inWorkspace()) return unconfirmed;
      if (isTargetActive()) return opened;
      const clicked = await click(next.index, false);
      if (missingAccessibility(clicked)) return permission;
      return clicked.ok && await confirm() ? opened : unconfirmed;
    }

    let tab = initial;
    for (const ms of [0, 350, 1200, 2800]) {
      if (ms) {
        await pause(ms);
        if (!await inWorkspace()) return noTab;
        tab = refresh();
        if (tab.state === 'closed') return { state: 'closed' };
        if (tab.state !== 'open') return noTab;
      }

      const chars = [...tab.name];
      const queries = tab.count > 1 ? ['sortable'] : [...new Set([
        tab.name, chars.slice(0, Math.ceil(chars.length / 2)).join(''), 'sortable',
      ])];
      for (const query of queries) {
        const observation = await read(query);
        if (!observation.snapshot) return observation;
        const candidate = findVisibleTab(observation.snapshot, tab, query === 'sortable');
        if (!candidate) continue;
        if (!await inWorkspace()) return noTab;
        let clicked = await click(candidate.index, false);
        if (!clicked.ok) {
          if (missingAccessibility(clicked)) return permission;
          if (!ellipsis.test(candidate.title) ||
            !/title ends in an ellipsis[\s\S]*--restore-window/iu.test(diagnostic(clicked))) return noTab;

          // Orca declined this background click before sending it. Use a fresh index for the retry.
          const fresh = await read('sortable');
          if (!fresh.snapshot) return fresh;
          const next = findVisibleTab(fresh.snapshot, tab, true);
          if (!next || !await inWorkspace()) return noTab;
          clicked = await click(next.index, ellipsis.test(next.title));
          if (!clicked.ok) return missingAccessibility(clicked) ? permission : noTab;
        }
        if (await confirm()) return opened;
        return retryAfterScroll();
      }
    }
    return noTab;
  };
}
