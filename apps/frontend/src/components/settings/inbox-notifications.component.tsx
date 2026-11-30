'use client';

import React, { useCallback, useEffect, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAILS = 20;

type InboxNotificationsResponse = { emails: string[] };

// One address per line, or separated by commas, semicolons or spaces.
const parseEmails = (value: string) =>
  value
    .split(/[\s,;]+/)
    .map((e) => e.trim())
    .filter(Boolean);

const InboxNotificationsComponent = () => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();

  const load = useCallback(async () => {
    return (await fetch('/settings/inbox-notifications')).json();
  }, []);

  const { data, isLoading, mutate } = useSWR<InboxNotificationsResponse>(
    'inbox-notifications',
    load,
    { revalidateOnFocus: false }
  );

  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (data?.emails) {
      setValue(data.emails.join('\n'));
    }
  }, [data]);

  const emails = parseEmails(value);
  const invalid = emails.filter((e) => !EMAIL_PATTERN.test(e));
  const tooMany = emails.length > MAX_EMAILS;

  const save = useCallback(async () => {
    setSaving(true);
    try {
      const res = await fetch('/settings/inbox-notifications', {
        method: 'POST',
        body: JSON.stringify({ emails }),
      });
      if (!res.ok) {
        toaster.show(
          t('inbox_notifications_failed', 'Could not save the addresses'),
          'warning'
        );
        return;
      }
      const saved: InboxNotificationsResponse = await res.json();
      mutate(saved, false);
      setValue(saved.emails.join('\n'));
      toaster.show(t('settings_updated', 'Settings updated'), 'success');
    } finally {
      setSaving(false);
    }
  }, [emails, fetch, mutate, toaster, t]);

  if (isLoading) {
    return (
      <div className="my-[16px] mt-[16px] bg-sixth border-fifth border rounded-[4px] p-[24px]">
        <div className="animate-pulse">{t('loading', 'Loading...')}</div>
      </div>
    );
  }

  return (
    <div className="my-[16px] mt-[16px] bg-sixth border-fifth border rounded-[4px] p-[24px] flex flex-col gap-[16px]">
      <div className="mt-[4px]">
        {t('inbox_notifications', 'Inbox notifications')}
      </div>
      <div className="text-[12px] text-customColor18">
        {t(
          'inbox_notifications_description',
          'When someone comments on our posts or sends us a private message, these addresses get one email per hourly check with everything new. One address per line. Leave empty to turn it off.'
        )}
      </div>
      <textarea
        className="bg-input border border-fifth rounded-[4px] p-[10px] text-[14px] min-h-[110px]"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="team@example.com"
      />
      {invalid.length > 0 && (
        <div className="text-[12px] text-red-400">
          {t('inbox_notifications_invalid', 'Not an email address:')}{' '}
          {invalid.join(', ')}
        </div>
      )}
      {tooMany && (
        <div className="text-[12px] text-red-400">
          {t('inbox_notifications_too_many', 'At most 20 addresses.')}
        </div>
      )}
      <button
        className="bg-customColor21 rounded-[4px] px-[18px] py-[8px] text-[14px] self-start disabled:opacity-40"
        disabled={saving || invalid.length > 0 || tooMany}
        onClick={save}
      >
        {saving ? t('saving', 'Saving...') : t('save', 'Save')}
      </button>
    </div>
  );
};

export default InboxNotificationsComponent;
