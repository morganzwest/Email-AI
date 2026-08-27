import { describe, expect, it } from 'vitest';
import { RETRY_POLICY, TASK_NAMES, TaskPayloads, assertTaskName, jobKey } from '../src/queue.js';

describe('queue contracts', () => {
  it('declares a retry policy for every task', () => {
    for (const name of TASK_NAMES) {
      expect(RETRY_POLICY[name], `no retry policy for ${name}`).toBeDefined();
      expect(RETRY_POLICY[name].maxAttempts).toBeGreaterThan(0);
    }
  });

  it('rejects an unknown task name', () => {
    expect(() => assertTaskName('not-a-task')).toThrow(/Unknown task name/);
  });

  it('rejects a payload missing its correlation id', () => {
    const result = TaskPayloads['classify-message'].safeParse({
      mailbox_id: '00000000-0000-0000-0000-000000000000',
      message_id: '00000000-0000-0000-0000-000000000001',
    });
    expect(result.success).toBe(false);
  });

  it('accepts a well-formed payload', () => {
    const result = TaskPayloads['ingest-message'].safeParse({
      mailbox_id: '00000000-0000-0000-0000-000000000000',
      correlation_id: 'hook-abcdef12',
      graph_id: 'AAMkAD',
      source: 'webhook',
    });
    expect(result.success).toBe(true);
  });

  it('rejects an ingest source the pipeline does not produce', () => {
    const result = TaskPayloads['ingest-message'].safeParse({
      mailbox_id: '00000000-0000-0000-0000-000000000000',
      correlation_id: 'hook-abcdef12',
      graph_id: 'AAMkAD',
      source: 'imap',
    });
    expect(result.success).toBe(false);
  });

  it('collapses duplicate work onto one job key', () => {
    expect(jobKey.classifyMessage('m1')).toBe(jobKey.classifyMessage('m1'));
    expect(jobKey.classifyMessage('m1')).not.toBe(jobKey.classifyMessage('m2'));
  });
});
