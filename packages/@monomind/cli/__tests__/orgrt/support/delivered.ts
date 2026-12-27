// What a scripted role was sent, one entry per message: the mailbox may deliver several queued messages as one.
import { parseMergedMessages } from '../../../src/orgrt/mailbox-merge.js';

export const deliveredMessages = (content: string): string[] => parseMergedMessages(content) ?? [content];
