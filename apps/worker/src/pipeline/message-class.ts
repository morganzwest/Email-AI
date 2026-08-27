/**
 * Manifest section 8.2. Message kind is set before any routing, from headers
 * plus sender. bulk, automated, system and calendar never receive drafts and
 * never produce respond action items.
 */
import type { MessageClass } from '@mailtriage/contracts';
import { AUTOMATED_LOCAL_PART, SYSTEM_LOCAL_PARTS } from '../style/lexicons.ts';

export interface HeaderFlags {
  readonly [name: string]: string;
}

export interface MessageClassInput {
  readonly fromAddress: string | null;
  readonly fromDomain: string | null;
  readonly headers: HeaderFlags;
  /** Domains the mailbox has learned are automated: n >= 10, never replied to. */
  readonly learnedAutomatedDomains?: ReadonlySet<string>;
}

/** Headers the pipeline keeps; everything else is discarded at ingest. */
export const RETAINED_HEADERS = [
  'auto-submitted',
  'list-unsubscribe',
  'list-id',
  'precedence',
  'x-failed-recipients',
  'content-class',
  'message-class',
  'x-ms-exchange-calendar-series-instance-id',
  'x-microsoft-classified',
  'return-path',
  'in-reply-to',
  'references',
] as const;

function header(headers: HeaderFlags, name: string): string {
  return (headers[name] ?? headers[name.toLowerCase()] ?? '').toLowerCase();
}

function localPart(address: string | null): string {
  if (!address) return '';
  return address.split('@')[0]?.toLowerCase() ?? '';
}

export function detectMessageClass(input: MessageClassInput): MessageClass {
  const { headers } = input;

  // calendar: an Outlook message class or content class naming a meeting.
  const messageClass = header(headers, 'message-class');
  const contentClass = header(headers, 'content-class');
  if (
    messageClass.includes('ipm.schedule') ||
    contentClass.includes('calendarmessage') ||
    contentClass.includes('meeting')
  ) {
    return 'calendar';
  }

  // system: delivery machinery.
  if (
    SYSTEM_LOCAL_PARTS.includes(localPart(input.fromAddress)) ||
    header(headers, 'x-failed-recipients') !== ''
  ) {
    return 'system';
  }

  // bulk: an unsubscribe route, a bulk precedence, or an auto-submitted header
  // whose value is anything other than "no".
  const autoSubmitted = header(headers, 'auto-submitted');
  const precedence = header(headers, 'precedence');
  if (
    header(headers, 'list-unsubscribe') !== '' ||
    ['bulk', 'list', 'junk'].includes(precedence) ||
    (autoSubmitted !== '' && autoSubmitted !== 'no')
  ) {
    return 'bulk';
  }

  // automated: a no-reply style local part, or a domain the mailbox has learned
  // never receives a reply.
  if (AUTOMATED_LOCAL_PART.test(localPart(input.fromAddress))) return 'automated';
  if (input.fromDomain && input.learnedAutomatedDomains?.has(input.fromDomain.toLowerCase())) {
    return 'automated';
  }

  return 'human';
}

/** Classes that never receive a draft and never produce a respond action. */
export function isNonHumanClass(cls: MessageClass): boolean {
  return cls === 'bulk' || cls === 'automated' || cls === 'system' || cls === 'calendar';
}
