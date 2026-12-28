import dayjs from 'dayjs';

// Google rejects an access token a few seconds before the expiry we store, and
// the hourly inbox sync starts exactly when an hourly token ends. Without a
// margin the sync sends a dead token every other hour.
export const TOKEN_REFRESH_MARGIN_MINUTES = 5;

/** A channel without an expiry date has a token that does not expire. */
export const tokenNeedsRefresh = (
  tokenExpiration: Date | string | null | undefined,
  now: Date = new Date()
): boolean =>
  !!tokenExpiration &&
  dayjs(tokenExpiration).isBefore(
    dayjs(now).add(TOKEN_REFRESH_MARGIN_MINUTES, 'minute')
  );
