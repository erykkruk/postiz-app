/** Turns a stored platform error into a sentence that says what to do. */
export const explain = (error: any): string => {
  if (error && typeof error === 'object') {
    error = error.message || JSON.stringify(error);
  }
  const e = String(error || '');
  if (e === 'RELOGIN')
    return 'Connection expired. Reconnect this channel in Calendar.';
  if (e.startsWith('TIMEOUT'))
    return 'The platform is responding too slowly. Try refreshing.';
  if (e.includes('pages_messaging') || e.includes('(#200)'))
    return 'Missing messaging permission. Reconnect this channel.';
  if (e.includes('(#3)') || e.includes('capability'))
    return 'The Meta app is not approved for messaging on this channel yet.';
  // The channel menu offers Reconnect only for an expired login. Adding the same
  // account again keeps the channel and its scheduled posts.
  if (/missing (some )?permissions/i.test(e))
    return 'Missing permissions. Add this account again in Calendar (Add Channel) and allow everything.';
  if (/invalid credentials/i.test(e))
    return 'The platform rejected our login. Click Refresh, and if this stays, reconnect the channel.';
  return e;
};
