import { describe, expect, it } from 'vitest';
import { explain } from './inbox.errors';

describe('explain', () => {
  it.each([
    'The account is missing some permissions to perform this action, please re-add the account and allow all permissions',
    'Facebook rejected the post due to missing permissions. Make sure your Facebook account has full content access to the Page linked to this Instagram account, then reconnect the channel.',
  ])('names missing permissions: %s', (error) => {
    expect(explain(error)).toBe(
      'Missing permissions. Add this account again in Calendar (Add Channel) and allow everything.'
    );
  });

  it('explains a rejected login', () => {
    expect(explain('Invalid Credentials')).toContain('Click Refresh');
  });

  it('explains an expired connection', () => {
    expect(explain('RELOGIN')).toBe(
      'Connection expired. Reconnect this channel in Calendar.'
    );
  });

  it('keeps the messaging permission message', () => {
    expect(explain('(#200) Requires pages_messaging permission')).toBe(
      'Missing messaging permission. Reconnect this channel.'
    );
  });

  it('shows an unknown error as it is', () => {
    expect(explain({ message: 'Something new' })).toBe('Something new');
  });
});
