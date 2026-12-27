import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createClickTab } from './click-tab.mjs';
import { findSessionTab, matchWorkspace, profileWorkspaceId, readCurrentSession, sessionId } from './current-session.mjs';
import { orcaDataStamp, readOrca, readOrcaReply } from './read-orca.mjs';
import { summarize } from './summarize.mjs';

const noFlow = message => ({ message, rounds: [] });
const bareWorkspace = id => id?.replace(/^(worktree|folder):/, '');

export function snapshotReader({ current = readCurrentSession, stamp = orcaDataStamp, read = readOrca } = {}) {
  let last;
  function snapshot(workspaceId, revision) {
    const selected = current(workspaceId);
    const version = selected.id ? stamp() : null;
    const key = JSON.stringify([workspaceId, selected.id, selected.name, selected.message, version]);
    if (last?.key !== key) {
      const windows = new Map();
      const source = selected.id ? read(selected.id, { includeReplies: false }) : null;
      if (source?.chats?.[selected.id] && selected.name) source.chats[selected.id].name = selected.name;
      const data = source ? summarize({ ...source, now: 0 }, {
        onReplyWindow: (id, window) => windows.set(id, window),
      }) : noFlow(selected.message);
      const serialized = JSON.stringify(data);
      last = {
        key: source?.error ? null : key,
        data, serialized, windows,
        locations: source?.locations ?? {},
        revision: last?.serialized === serialized ? last.revision : randomUUID(),
      };
    }
    return revision === last.revision ? { unchanged: true } : { revision: last.revision, data: last.data };
  }
  return { snapshot, window: id => last?.windows.get(id), location: id => last?.locations[id] };
}

async function reveal(host, id, location, targetTab, clickTab, wait, signal) {
  const failure = { state: 'unavailable' };
  if (!id) return failure;
  const tab = targetTab(id, bareWorkspace(location?.workspaceId));
  const target = tab.workspaceId ? { ...location, workspaceId: tab.workspaceId } : location;
  let name = tab.name;
  const result = state => ({ state, ...(name ? { name } : {}) });
  const call = async (method, input) => {
    signal.throwIfAborted();
    return host.call(method, input, { signal });
  };

  let workspace;
  try {
    const { workspaces } = await call('workspace.list');
    workspace = matchWorkspace(target, workspaces);
  } catch {
    // The current workspace can still supply a terminal when listing fails.
  }
  try {
    const query = workspace ? { workspaceId: workspace.id } : undefined;
    const { agents } = await call('agents.list', query);
    const agent = agents.find(item => item.terminalId && sessionId(item.sessionId) === id);
    if (agent && !signal?.aborted) {
      const focused = await call('terminal.focus', { terminalId: agent.terminalId });
      if (focused.focused) return result('terminal');
    }
  } catch {
    // A structured conversation or a stale terminal can still use workspace.open.
  }
  if (tab.state === 'closed') return result('closed');
  if (tab.state === 'profile-error') return result('profile-error');
  if (tab.state !== 'open') return result('not-found');
  if (!workspace) return result('unavailable');

  const workspaceIds = new Set([workspace.id, profileWorkspaceId(workspace), tab.workspaceId].map(bareWorkspace));
  const verifyWorkspace = async () => {
    const context = await call('workspace.readContext').catch(() => null);
    return !signal?.aborted && !!context?.workspaceId && workspaceIds.has(bareWorkspace(context.workspaceId));
  };
  try {
    if (!await verifyWorkspace()) {
      if (signal?.aborted) return result('not-found');
      const opened = await call('workspace.open', { workspaceId: workspace.id });
      if (!opened.opened) return result('unavailable');
      let arrived = await verifyWorkspace();
      for (let attempt = 0; !arrived && !signal?.aborted && attempt < 10; attempt++) {
        await wait(200);
        arrived = await verifyWorkspace();
      }
      if (!arrived) return result('unavailable');
      // The workspace context can update before the window renders its tab bar.
      await wait(400);
      if (!await verifyWorkspace()) return result('not-found');
    }

    const refresh = () => {
      const updated = targetTab(id, tab.workspaceId);
      if (updated.state === 'open' && updated.workspaceId !== tab.workspaceId) return { state: 'ambiguous' };
      name = updated.name || name;
      return updated;
    };
    const clicked = await clickTab(tab, refresh, verifyWorkspace, {
      isTargetActive: () => readCurrentSession(tab.workspaceId ?? profileWorkspaceId(workspace)).id === id,
      signal,
    });
    return result(clicked.state);
  } catch {
    return result('not-found');
  }
}

export default function activate(orca, {
  reader = snapshotReader(), reply = readOrcaReply, targetTab = findSessionTab, wait = delay,
  clickTab = createClickTab({ wait }),
} = {}) {
  let mapped;
  let revealing = false;
  orca.panels.handle('waypoint.snapshot', async (input, { signal }) => {
    let workspaceId = input?.workspaceId;
    if (typeof workspaceId !== 'string') {
      try {
        workspaceId = (await orca.host.call('workspace.readContext', undefined, { signal }))?.workspaceId;
      } catch {
        return { data: noFlow('无法读取 Orca 的当前工作区。') };
      }
    }
    if (workspaceId?.startsWith('identity:')) {
      if (mapped?.id !== workspaceId) {
        try {
          const { workspaces } = await orca.host.call('workspace.list', undefined, { signal });
          const workspace = workspaces.find(item => item.id === workspaceId);
          const profileId = profileWorkspaceId(workspace);
          if (profileId) mapped = { id: workspaceId, profileId };
        } catch {
          // A disappearing workspace may be listed again on the next refresh.
        }
      }
      if (mapped?.id !== workspaceId) {
        return { data: noFlow('暂时无法读取当前工作区对应的对话。') };
      }
      workspaceId = mapped.profileId;
    }
    if (signal.aborted) return null;
    return reader.snapshot(workspaceId, input?.revision);
  });
  orca.panels.handle('waypoint.reply', input => {
    const window = reader.window(input?.id);
    return window ? reply(window) : { text: null };
  });
  orca.panels.handle('waypoint.reveal', async (input, { signal } = {}) => {
    if (revealing) return { state: 'busy' };
    const session = sessionId(input?.id);
    const deadline = AbortSignal.timeout(17000);
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
    revealing = true;
    try {
      return await reveal(orca.host, session, reader.location(session), targetTab, clickTab, wait, bounded);
    } finally {
      revealing = false;
    }
  });
}
