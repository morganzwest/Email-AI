/** Manifest 8.2. Kind is decided from headers plus sender, before any routing. */
import { describe, expect, it } from 'vitest';
import { detectMessageClass, isNonHumanClass } from '../../src/pipeline/message-class.ts';

const base = { fromAddress: 'sam@acme.co.uk', fromDomain: 'acme.co.uk', headers: {} };

describe('detectMessageClass', () => {
  it('defaults to human', () => {
    expect(detectMessageClass(base)).toBe('human');
  });

  it('detects a calendar message from its Outlook message class', () => {
    expect(
      detectMessageClass({ ...base, headers: { 'message-class': 'IPM.Schedule.Meeting.Request' } }),
    ).toBe('calendar');
  });

  it('detects a bounce from the sender', () => {
    expect(
      detectMessageClass({ ...base, fromAddress: 'MAILER-DAEMON@acme.co.uk' }),
    ).toBe('system');
  });

  it('detects a bounce from X-Failed-Recipients', () => {
    expect(
      detectMessageClass({ ...base, headers: { 'x-failed-recipients': 'gone@acme.co.uk' } }),
    ).toBe('system');
  });

  it('detects bulk from List-Unsubscribe', () => {
    expect(
      detectMessageClass({ ...base, headers: { 'list-unsubscribe': '<mailto:x@y.com>' } }),
    ).toBe('bulk');
  });

  it('detects bulk from Precedence', () => {
    expect(detectMessageClass({ ...base, headers: { precedence: 'bulk' } })).toBe('bulk');
  });

  it('treats Auto-Submitted: no as human, not bulk', () => {
    expect(detectMessageClass({ ...base, headers: { 'auto-submitted': 'no' } })).toBe('human');
  });

  it('treats any other Auto-Submitted value as bulk', () => {
    expect(
      detectMessageClass({ ...base, headers: { 'auto-submitted': 'auto-generated' } }),
    ).toBe('bulk');
  });

  it('detects automated senders by local part', () => {
    for (const local of ['no-reply', 'noreply', 'do-not-reply', 'notifications', 'alerts']) {
      expect(detectMessageClass({ ...base, fromAddress: `${local}@acme.co.uk` })).toBe('automated');
    }
  });

  it('detects a learned automated domain', () => {
    expect(
      detectMessageClass({
        ...base,
        fromAddress: 'updates@statuspage.io',
        fromDomain: 'statuspage.io',
        learnedAutomatedDomains: new Set(['statuspage.io']),
      }),
    ).toBe('automated');
  });

  it('checks calendar before bulk, so a meeting invite is not a newsletter', () => {
    expect(
      detectMessageClass({
        ...base,
        headers: { 'message-class': 'IPM.Schedule.Meeting.Request', precedence: 'bulk' },
      }),
    ).toBe('calendar');
  });
});

describe('isNonHumanClass', () => {
  it('excludes every class that must never get a draft', () => {
    expect(['bulk', 'automated', 'system', 'calendar'].every((c) => isNonHumanClass(c as never))).toBe(
      true,
    );
    expect(isNonHumanClass('human')).toBe(false);
    expect(isNonHumanClass('unknown')).toBe(false);
  });
});
