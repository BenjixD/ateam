// The orchestrator's notices, and for an always-on team the ones meant for the user as well: a member waiting for the user's yes or no
// (`[permission]`) or one that did not retire cleanly (`[team ...]`) also go to the inbox, with a notification, while no terminal is
// attached. Nothing is dropped or changed: the orchestrator reads what it read before.
import type { Team } from '../model/types';
import { NoticeBox, TIDY_NOTICE } from '../tasks/NoticeBox';
import { firstLine } from '../shared/text';
import { isAlwaysOn } from '../team/alwaysOn';
import { isTerminalAttached } from './attached';
import type { Teller } from './tell';

export interface NoticeRouting {
  teller: Pick<Teller, 'tell'>;
  team: (teamId: string) => Team | undefined;
  folder: (teamId: string) => string;
  attached?: (teamFolder: string) => boolean;
  log?: (message: string) => void;
}

export const isUserNotice = (text: string): boolean => text.startsWith('[permission]') || (text.startsWith('[team') && !text.startsWith(TIDY_NOTICE));

export class RoutedNoticeBox extends NoticeBox {
  /** `folder`: as for `NoticeBox`. */
  constructor(folder: ((teamId: string) => string) | undefined, private readonly routing: NoticeRouting) {
    super(folder);
  }

  override add(teamId: string, text: string): void {
    const waiting = this.pending(teamId).includes(text);
    super.add(teamId, text);
    if (waiting || !isUserNotice(text)) return;
    const team = this.routing.team(teamId);
    if (!team || !isAlwaysOn(team)) return;
    if ((this.routing.attached ?? isTerminalAttached)(this.routing.folder(teamId))) return;
    const permission = text.startsWith('[permission]');
    void this.routing.teller.tell({
      team: team.id,
      name: team.name,
      kind: permission ? 'permission' : 'team',
      title: permission ? 'A member is waiting for your yes or no' : 'A member needs a look',
      text: firstLine(text.replace(/^\[[^\]]*\]\s*/, ''), 500).text,
    }).catch(error => this.routing.log?.(`could not tell the user: ${(error as Error).message}`));
  }
}
