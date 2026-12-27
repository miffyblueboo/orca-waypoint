import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultDb, isSessionId, open, parseJson } from './read-orca.mjs';

const agentTab = 'structured-agent-session-';
const profileError = '无法读取 Orca 的当前对话。请切到对话标签后稍等片刻。';
const noChat = '当前标签页没有打开对话。';

function displayLabel(tab) {
  const customLabel = typeof tab?.customLabel === 'string' ? tab.customLabel.trim() : '';
  return customLabel || tab?.label;
}

export function sessionId(value) {
  if (typeof value !== 'string') return null;
  const id = value.replace(/^(orca_session_id:|structured-agent-session-)/, '');
  return isSessionId(id) ? id.toLowerCase() : null;
}

export function resolveCurrentTab(groups, activeGroup, type, tabs = []) {
  if (!Array.isArray(groups) || !groups.length) return { message: noChat };
  const group = activeGroup ? groups.find(item => item.id === activeGroup) : groups.length === 1 ? groups[0] : null;
  if (!group) return { message: profileError };
  const tabId = group.activeTabId;
  if (!tabId?.startsWith(agentTab) || (type && type !== 'agent-session')) return { message: noChat };
  const tab = Array.isArray(tabs) ? tabs.find(item => item.id === tabId) : null;
  const id = sessionId(tabId);
  if (!id || (tab?.contentType && tab.contentType !== 'agent-session')) return { message: profileError };
  return { id, name: displayLabel(tab) };
}

const rawWorkspace = id => id.replace(/^(worktree|folder):/, '');

export function profileWorkspaceId(workspace) {
  if (!workspace) return null;
  if (workspace.projectId && workspace.path) return workspace.projectId + '::' + workspace.path;
  return rawWorkspace(workspace.id);
}

function withProfile(read, directory) {
  try {
    const index = parseJson(readFileSync(join(directory, 'orca-profile-index.json'), 'utf8'));
    const profile = index?.activeProfileId;
    if (typeof profile !== 'string' || !/^[\w-]+$/.test(profile)) return { message: profileError };
    const { db } = open(join(directory, 'profiles', profile, 'profile-state.db'), 'Orca 配置数据库');
    if (!db) return { message: profileError };
    try {
      const part = db.prepare(`
        SELECT payload FROM profile_state_document_parts
        WHERE domain = 'workspaceSession' AND part_key = ?
      `);
      const get = (...key) => parseJson(part.get(JSON.stringify(key))?.payload);
      return read(get, db);
    } finally {
      db.close();
    }
  } catch {
    return { message: profileError };
  }
}

export function readCurrentSession(workspaceId, directory = defaultDb) {
  if (!workspaceId) return { message: '请先打开一个 Orca 工作区。' };
  return withProfile(get => {
    const keys = [...new Set([workspaceId, rawWorkspace(workspaceId)])];
    for (const key of keys) {
      const groups = get('tabGroups', key);
      if (groups) return resolveCurrentTab(groups, get('activeGroupIdByWorktree', key),
        get('activeTabTypeByWorktree', key), get('unifiedTabs', key));
    }
    return { message: noChat };
  }, directory);
}

export const tabTitle = value => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';

function layoutOrder(layout) {
  if (layout?.type === 'leaf') return [layout.groupId];
  return layout?.type === 'split' ? [...layoutOrder(layout.first), ...layoutOrder(layout.second)] : [];
}

export function describeSessionTab(target, tabs, groups, layout) {
  const name = tabTitle(displayLabel(target));
  const ambiguous = { state: 'ambiguous', name };
  if (!name || !Array.isArray(groups) || !groups.length) return ambiguous;
  const order = groups.length === 1 ? [groups[0].id] : layoutOrder(layout);
  const byGroup = new Map(groups.map(group => [group.id, group]));
  if (order.length !== groups.length || new Set(order).size !== order.length ||
    order.some(id => !Array.isArray(byGroup.get(id)?.tabOrder))) return ambiguous;

  const orderedIds = order.flatMap(id => byGroup.get(id).tabOrder);
  const byTab = new Map(tabs.map(tab => [tab.id, tabTitle(displayLabel(tab))]));
  const titles = orderedIds.map(id => byTab.get(id));
  const sameName = orderedIds.filter((_, index) => titles[index] === name);
  const position = sameName.indexOf(target.id);
  // A partially persisted layout cannot establish the order of identical tabs.
  if (position < 0 || new Set(orderedIds).size !== orderedIds.length ||
    titles.some(title => title === undefined) || orderedIds.length !== byTab.size) return ambiguous;
  const group = groups.find(item => item.tabOrder.includes(target.id));
  const index = group.tabOrder.indexOf(target.id);
  const active = group.tabOrder.indexOf(group.activeTabId);
  return { state: 'open', name, count: sameName.length, position, titles,
    scrollOffset: active < 0 ? null : index - active };
}

export function findSessionTab(id, workspaceId, directory = defaultDb) {
  const located = withProfile((get, db) => {
    const find = tabs => Array.isArray(tabs) ? tabs.filter(tab => tab.id?.startsWith(agentTab) &&
      (!tab.contentType || tab.contentType === 'agent-session') && sessionId(tab.id) === id) : [];
    const describe = (matches, tabs, key) => matches.length === 1 ? {
      ...describeSessionTab(matches[0], tabs, get('tabGroups', key), get('tabGroupLayouts', key)),
      workspaceId: key,
    } : { state: 'ambiguous', name: displayLabel(matches[0]) };

    if (workspaceId) {
      const tabs = get('unifiedTabs', workspaceId);
      const matches = find(tabs);
      if (matches.length) return describe(matches, tabs, workspaceId);
    }
    // Legacy locations can be missing or stale. Only scan unified tab shards.
    const shards = db.prepare(`
      SELECT part_key, payload FROM profile_state_document_parts
      WHERE domain = 'workspaceSession' AND part_key >= '["unifiedTabs",' AND part_key < '["unifiedTabs"-'
    `);
    let match;
    for (const row of shards.iterate()) {
      const tabs = parseJson(row.payload);
      if (!Array.isArray(tabs)) return { state: 'profile-error', message: profileError };
      const matches = find(tabs);
      if (!matches.length) continue;
      if (match) return { state: 'ambiguous', name: match.name };
      match = describe(matches, tabs, parseJson(row.part_key)?.[1]);
    }
    return match ?? { state: 'closed' };
  }, directory);
  return located.state ? located : { state: 'profile-error', message: located.message };
}

export function matchWorkspace(location, workspaces) {
  if (!location?.workspaceId) return null;
  const raw = rawWorkspace(location.workspaceId);
  const kind = location.workspaceKind === 'git-worktree' ? 'worktree'
    : location.workspaceKind === 'folder' ? 'folder' : null;
  const hostId = location.executionHostId ?? 'local';
  const path = raw.includes('::') ? raw.slice(raw.indexOf('::') + 2) : raw.startsWith('/') ? raw : null;
  const eligible = workspaces.filter(item => (item.hostId ?? 'local') === hostId);
  const exact = eligible.find(item => item.id === location.workspaceId);
  if (exact) return exact;
  const normalized = eligible.filter(item => rawWorkspace(item.id) === raw);
  if (normalized.length) return normalized.length === 1 ? normalized[0] : null;
  const paths = eligible.filter(item => path && item.path === path);
  if (paths.length <= 1) return paths[0] ?? null;
  const sameKind = kind ? paths.filter(item => item.kind === kind) : [];
  return sameKind.length === 1 ? sameKind[0] : null;
}
