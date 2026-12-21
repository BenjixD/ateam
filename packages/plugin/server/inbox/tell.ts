// "Tell the user": one inbox entry and one notification, for something an always-on team found that the user should know. A run
// that finds nothing new tells nothing and ends its turn with no text; a call that says NO_REPLY anyway writes nothing: no entry, no notification.
import { Inbox, type InboxEntry, type InboxInput } from './Inbox';
import { notify, type NotifyDeps, type NotifyResult } from './notify';

export const NO_REPLY = 'NO_REPLY';

/** The whole text, ignoring case, spaces, quotes, backticks and a closing full stop, is NO_REPLY (or NO REPLY). */
export function isNoReply(text: string | undefined): boolean {
  return /^[\s"'`*_]*no[_ ]reply[\s"'`*_.!]*$/i.test(text ?? '');
}

export interface TellResult {
  /** An entry was written. */
  written: boolean;
  entry?: InboxEntry;
  /** Why nothing was written: NO_REPLY, nothing to say, or the same entry is still unread. */
  skipped?: 'no-reply' | 'empty' | 'duplicate';
  notified?: NotifyResult;
}

export interface TellerDeps {
  inbox?: Inbox;
  notify?: NotifyDeps;
  now?: () => number;
  /** The same entry (team, kind, title, text, link) unread this recently is not written again (default 10 minutes). */
  dedupeMs?: number;
  log?: (message: string) => void;
}

export class Teller {
  private readonly inbox: Inbox;

  constructor(private readonly deps: TellerDeps = {}) {
    this.inbox = deps.inbox ?? new Inbox({ now: deps.now });
  }

  /** Writes the entry and shows the notification. Never throws: a failed notification still leaves the entry in the inbox. */
  async tell(input: InboxInput & { name?: string }): Promise<TellResult> {
    if (isNoReply(input.title) || isNoReply(input.text)) return { written: false, skipped: 'no-reply' };
    if (!input.title.trim() && !input.text?.trim()) return { written: false, skipped: 'empty' };
    const entryInput = input.title.trim() ? input : { ...input, title: input.text ?? '' };
    const now = (this.deps.now ?? Date.now)();
    const since = now - (this.deps.dedupeMs ?? 10 * 60_000);
    const same = this.inbox.list({ team: input.team, unread: true, since }).find(e => e.kind === input.kind.toLowerCase()
      && e.title === entryInput.title.replace(/\s+/g, ' ').trim() && (e.text ?? '') === (input.text ?? '').replace(/\s+/g, ' ').trim() && (e.url ?? '') === (input.url ?? ''));
    if (same) return { written: false, skipped: 'duplicate', entry: same };
    const entry = await this.inbox.append(entryInput);
    let notified: NotifyResult | undefined;
    try {
      notified = await notify({ title: input.name ? `${input.name}: ${entry.title}` : entry.title, message: entry.text || entry.title, url: entry.url }, this.deps.notify);
    } catch (error) {
      this.deps.log?.(`notification failed: ${(error as Error).message}`);
    }
    return { written: true, entry, ...(notified ? { notified } : {}) };
  }
}
