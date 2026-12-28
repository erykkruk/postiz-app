import { describe, expect, it } from 'vitest';
import { tokenNeedsRefresh } from './token.expiry';

const SYNC_START = new Date('2026-12-28T13:07:04.584Z');

describe('tokenNeedsRefresh', () => {
  it('refreshes a token that ends seconds after the sync starts', () => {
    expect(
      tokenNeedsRefresh(new Date('2026-12-28T13:07:08.566Z'), SYNC_START)
    ).toBe(true);
  });

  it('refreshes an expired token', () => {
    expect(
      tokenNeedsRefresh(new Date('2026-12-28T12:00:00Z'), SYNC_START)
    ).toBe(true);
  });

  it('keeps a token that is valid for longer than the margin', () => {
    expect(
      tokenNeedsRefresh(new Date('2026-12-28T13:13:00Z'), SYNC_START)
    ).toBe(false);
  });

  it('keeps a token without an expiry date', () => {
    expect(tokenNeedsRefresh(null, SYNC_START)).toBe(false);
    expect(tokenNeedsRefresh(undefined, SYNC_START)).toBe(false);
  });
});
