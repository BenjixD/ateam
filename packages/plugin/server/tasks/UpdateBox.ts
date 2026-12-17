/**
 * Task updates, per member: who has to look at which task. A task change that the other side must act on is recorded here for that member, and
 * stays "unread" until the member reads the task (task_get, task_list, task_wait) or is told about it in a prompt.
 * `agent.turn.after` points a member at what it still has unread, so a change is never lost, and reading, not being
 * pointed at, clears it.
 *
 * Only the plugin process writes it. It is kept in memory: after a restart, tasks are still in the store and a member
 * finds them with task_list.
 */

interface UpdateItem {
  /** Order of changes in the team: the item is unread while this is above `readSeq`. */
  changedSeq: number;
  readSeq: number;
  /** Pointers sent about this change since it happened. */
  pushes: number;
}

export interface UnreadItem extends UpdateItem {
  taskId: string;
}

const MAX_IDS_SHOWN = 5;

function idList(taskIds: string[]): string {
  const more = taskIds.length > MAX_IDS_SHOWN ? ` +${taskIds.length - MAX_IDS_SHOWN} more` : '';
  return `${taskIds.slice(0, MAX_IDS_SHOWN).join(', ')}${more}`;
}

/** The one line that tells a member what needs it: unread tasks (ids only) and tasks it stopped on while they are still open. */
export function updatesText(unreadIds: string[], openIds: string[] = []): string {
  const parts: string[] = [];
  if (unreadIds.length) parts.push(`${unreadIds.length} ${unreadIds.length === 1 ? 'task needs' : 'tasks need'} you (${idList(unreadIds)}): task_list`);
  if (openIds.length) parts.push(`${idList(openIds)} ${openIds.length === 1 ? 'is' : 'are'} open and you stopped: task_update ${openIds.length === 1 ? 'it' : 'each'}`);
  return `[agent-teams] ${parts.join('; ')}`;
}

export class UpdateBox {
  private seq = 0;
  /** team -> label -> taskId -> item */
  private readonly items = new Map<string, Map<string, Map<string, UpdateItem>>>();

  private mine(teamId: string, label: string): Map<string, UpdateItem> {
    let team = this.items.get(teamId);
    if (!team) this.items.set(teamId, (team = new Map()));
    let mine = team.get(label);
    if (!mine) team.set(label, (mine = new Map()));
    return mine;
  }

  /** A change `label` has to look at: starts a new episode (unread again, no pushes yet). */
  notify(teamId: string, label: string, taskId: string): void {
    const mine = this.mine(teamId, label);
    mine.set(taskId, { changedSeq: ++this.seq, readSeq: mine.get(taskId)?.readSeq ?? 0, pushes: 0 });
  }

  /** `label` has read these tasks: whatever changed so far is no longer unread. */
  markRead(teamId: string, label: string, taskIds: string[]): void {
    const mine = this.mine(teamId, label);
    for (const taskId of taskIds) {
      const item = mine.get(taskId);
      if (item && item.readSeq < item.changedSeq) item.readSeq = this.seq;
    }
  }

  /** Unread items of one member, oldest change first. */
  unread(teamId: string, label: string): UnreadItem[] {
    return [...this.mine(teamId, label)]
      .filter(([, item]) => item.changedSeq > item.readSeq)
      .map(([taskId, item]) => ({ taskId, ...item }))
      .sort((a, b) => a.changedSeq - b.changedSeq);
  }

  /** Records that a pointer to these tasks was delivered. */
  pushed(teamId: string, label: string, taskIds: string[]): void {
    const mine = this.mine(teamId, label);
    for (const taskId of taskIds) {
      const item = mine.get(taskId);
      if (item) item.pushes += 1;
    }
  }
}
