'use client';

import { FC, useCallback } from 'react';
import useSWR from 'swr';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useUser } from '@gitroom/frontend/components/layout/user.context';

dayjs.extend(utc);

// Stats rows are keyed by the publish time, which can drift from the planned
// date (retries, missing-post sweep), so the lookup window is a bit wider.
const LOOKUP_WINDOW_DAYS = 2;
const MS_PER_SECOND = 1000;

type ReportItem = {
  postId?: string;
  url?: string;
  fetchedAt?: string;
  error?: string;
  metrics: Record<string, unknown>;
};

const SHOWN_METRICS: ReadonlyArray<[string, string]> = [
  ['views', 'Views'],
  ['reach', 'Reach'],
  ['likes', 'Likes'],
  ['comments', 'Comments'],
  ['shares', 'Shares'],
  ['saves', 'Saves'],
  ['followersGained', 'New followers'],
];

/**
 * Link to the live publication and its numbers, shown on the preview page.
 *
 * Only for a logged-in team member: the preview is also the page shared with
 * clients, and the stats endpoint is organization-scoped anyway.
 */
export const PostReleaseStats: FC<{
  postId: string;
  publishDate: string;
  releaseURL?: string;
}> = ({ postId, publishDate, releaseURL }) => {
  const t = useT();
  const user = useUser();
  const fetch = useFetch();

  const load = useCallback(async () => {
    const query = new URLSearchParams({
      from: dayjs.utc(publishDate).subtract(LOOKUP_WINDOW_DAYS, 'day').format(),
      to: dayjs.utc(publishDate).add(LOOKUP_WINDOW_DAYS, 'day').format(),
    }).toString();
    const data = await (await fetch(`/posts/stats/report?${query}`)).json();
    return ((data?.items || []) as ReportItem[]).find(
      (item) => item.postId === postId
    );
  }, [fetch, postId, publishDate]);

  const { data: item } = useSWR(
    user?.id ? `preview-stats-${postId}` : null,
    load,
    { revalidateOnFocus: false }
  );

  if (!user?.id) {
    return null;
  }

  const url = item?.url || (releaseURL?.startsWith('http') ? releaseURL : '');
  const metrics = item?.metrics || {};
  const shown = SHOWN_METRICS.filter(
    ([key]) => typeof metrics[key] === 'number'
  );
  const avgWatchMs = metrics.avgWatchMs;

  if (!url && !shown.length) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-[8px] text-[13px]">
      {!!url && (
        <a
          href={url.split(',')[0]}
          target="_blank"
          rel="noopener noreferrer"
          className="px-[12px] py-[6px] rounded-[8px] bg-btnPrimary text-white hover:opacity-80"
        >
          {t('open_on_platform', 'Open on the platform')}
        </a>
      )}
      {shown.map(([key, label]) => (
        <span
          key={key}
          className="px-[10px] py-[6px] rounded-[8px] bg-newBgColor text-textItemBlur"
        >
          <span className="text-newTextColor font-[600]">
            {Math.round(metrics[key] as number).toLocaleString('pl-PL')}
          </span>{' '}
          {t(`post_stat_${key}`, label)}
        </span>
      ))}
      {typeof avgWatchMs === 'number' && avgWatchMs > 0 && (
        <span className="px-[10px] py-[6px] rounded-[8px] bg-newBgColor text-textItemBlur">
          <span className="text-newTextColor font-[600]">
            {(avgWatchMs / MS_PER_SECOND).toFixed(1)} s
          </span>{' '}
          {t('post_stat_avg_watch', 'avg. watched')}
        </span>
      )}
      {!!item?.fetchedAt && (
        <span className="text-[11px] text-textItemBlur">
          {t('stats_updated', 'updated')}{' '}
          {dayjs.utc(item.fetchedAt).local().format('DD.MM HH:mm')}
        </span>
      )}
    </div>
  );
};
