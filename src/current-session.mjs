import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultDb, isSessionId, open, parseJson } from './read-orca.mjs';

const agentTab = 'structured-agent-session-';
const profileError = '无法读取 Orca 的当前对话。请切到对话标签后稍等片刻。';
const noChat = '当前标签页没有打开对话。';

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
  return { id, name: tab?.label };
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

export function findSessionTab(id, workspaceId, directory = defaultDb) {
  return withProfile((get, db) => {
    const find = tabs => Array.isArray(tabs) ? tabs.find(tab => sessionId(tab.id) === id) : null;
    if (workspaceId) {
      const tab = find(get('unifiedTabs', workspaceId));
      if (tab) return { name: tab.label, workspaceId };
    }
    // Only used on ↗ for legacy records that do not point to an open tab.
    // Range on the primary key keeps this within unified tab shards.
    const shards = db.prepare(`
      SELECT part_key, payload FROM profile_state_document_parts
      WHERE domain = 'workspaceSession' AND part_key >= '["unifiedTabs",' AND part_key < '["unifiedTabs"-'
    `);
    const matches = [];
    for (const row of shards.iterate()) {
      const tab = find(parseJson(row.payload));
      if (tab) matches.push({ name: tab.label, workspaceId: parseJson(row.part_key)?.[1] });
    }
    return matches.length === 1 ? matches[0] : {};
  }, directory);
}

export function matchWorkspace(location, workspaces) {
  if (!location?.workspaceId) return null;
  const raw = rawWorkspace(location.workspaceId);
  const kind = location.workspaceKind === 'git-worktree' ? 'worktree'
    : location.workspaceKind === 'folder' ? 'folder' : null;
  const hostId = location.executionHostId ?? 'local';
  const path = raw.includes('::') ? raw.slice(raw.indexOf('::') + 2) : raw.startsWith('/') ? raw : null;
  const eligible = workspaces.filter(item => (item.hostId ?? 'local') === hostId && (!kind || item.kind === kind));
  const exact = eligible.find(item => item.id === location.workspaceId || rawWorkspace(item.id) === raw);
  if (exact) return exact;
  const paths = eligible.filter(item => path && item.path === path);
  return paths.length === 1 ? paths[0] : null;
}
