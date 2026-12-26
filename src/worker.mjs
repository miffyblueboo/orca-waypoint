import { randomUUID } from 'node:crypto';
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

async function reveal(host, id, location, targetTab) {
  const failure = { state: 'unavailable' };
  if (!id) return failure;
  const tab = targetTab(id, bareWorkspace(location?.workspaceId));
  const target = tab.workspaceId ? { ...location, workspaceId: tab.workspaceId } : location;
  const result = state => ({ state, ...(tab.name ? { name: tab.name } : {}) });

  let workspace;
  try {
    const { workspaces } = await host.call('workspace.list');
    workspace = matchWorkspace(target, workspaces);
  } catch {
    // The current workspace can still supply a terminal when listing fails.
  }
  try {
    const query = workspace ? { workspaceId: workspace.id } : undefined;
    const { agents } = await host.call('agents.list', query);
    const agent = agents.find(item => item.terminalId && sessionId(item.sessionId) === id);
    if (agent) {
      const focused = await host.call('terminal.focus', { terminalId: agent.terminalId });
      if (focused.focused) return result('terminal');
    }
  } catch {
    // A structured conversation or a stale terminal can still use workspace.open.
  }
  if (!workspace) return result('unavailable');
  try {
    const context = await host.call('workspace.readContext');
    const alreadyHere = context?.workspaceId && (
      context.workspaceId === workspace.id || bareWorkspace(context.workspaceId) === bareWorkspace(target.workspaceId)
    );
    if (alreadyHere) return result('current');
    const opened = await host.call('workspace.open', { workspaceId: workspace.id });
    return result(opened.opened ? 'workspace' : 'unavailable');
  } catch {
    return result('unavailable');
  }
}

export default function activate(orca, { reader = snapshotReader(), reply = readOrcaReply, targetTab = findSessionTab } = {}) {
  let mapped;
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
  orca.panels.handle('waypoint.reply', ({ id }) => {
    const window = reader.window(id);
    return window ? reply(window) : { text: null };
  });
  orca.panels.handle('waypoint.reveal', ({ id }) => {
    const session = sessionId(id);
    return reveal(orca.host, session, reader.location(session), targetTab);
  });
}
