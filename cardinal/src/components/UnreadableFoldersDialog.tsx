import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';

export type UnreadableReason = 'protected' | 'permission' | 'missing' | 'other';

export type UnreadableFolder = {
  path: string;
  errno: number;
  reason: UnreadableReason;
  owner: string | null;
  mode: string | null;
};

type UnreadableFoldersResponse = {
  total: number;
  items: UnreadableFolder[];
};

const REASONS: UnreadableReason[] = ['permission', 'protected', 'missing', 'other'];

type Props = {
  onClose: () => void;
  onReveal: (path: string) => void;
};

/**
 * Lists the folders the last size scan could not read, grouped by why. With Full Disk Access
 * granted these are root-only or SIP-protected folders that no app permission opens.
 */
export function UnreadableFoldersDialog({ onClose, onReveal }: Props): React.JSX.Element {
  const { t, i18n } = useTranslation();
  const [data, setData] = useState<UnreadableFoldersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    invoke<UnreadableFoldersResponse>('get_unreadable_folders')
      .then((response) => {
        if (!cancelled) setData(response);
      })
      .catch((cause) => {
        if (!cancelled) setError(String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose]);

  const groups = useMemo(
    () =>
      REASONS.map((reason) => ({
        reason,
        items: (data?.items ?? []).filter((item) => item.reason === reason),
      })).filter((group) => group.items.length > 0),
    [data],
  );

  const count = (value: number) => value.toLocaleString(i18n.language);

  return (
    <div
      className="preferences-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('sizes.unreadableDialog.title')}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="preferences-card unreadable-card">
        <header className="preferences-card__header unreadable-card__header">
          <h2 className="preferences-card__title">{t('sizes.unreadableDialog.title')}</h2>
          <button type="button" className="unreadable-card__close" onClick={onClose}>
            {t('sizes.unreadableDialog.close')}
          </button>
        </header>
        <p className="unreadable-card__intro">{t('sizes.unreadableDialog.intro')}</p>
        {error ? <p className="unreadable-card__error">{error}</p> : null}
        {!data && !error ? <p>{t('sizes.unreadableDialog.loading')}</p> : null}
        {data && data.total > data.items.length ? (
          <p className="unreadable-card__note">
            {t('sizes.unreadableDialog.truncated', {
              shown: count(data.items.length),
              total: count(data.total),
            })}
          </p>
        ) : null}
        <div className="unreadable-card__list">
          {groups.map((group) => (
            <section key={group.reason} className="unreadable-group">
              <h3>
                {t(`sizes.unreadableDialog.reasons.${group.reason}.title`)} (
                {count(group.items.length)})
              </h3>
              <p className="unreadable-group__why">
                {t(`sizes.unreadableDialog.reasons.${group.reason}.why`)}
              </p>
              <ul>
                {group.items.map((item) => (
                  <li key={item.path}>
                    <button
                      type="button"
                      className="unreadable-path"
                      onClick={() => onReveal(item.path)}
                      title={t('sizes.unreadableDialog.reveal')}
                    >
                      {item.path}
                    </button>
                    {item.owner || item.mode ? (
                      <span className="unreadable-meta">
                        {[item.owner, item.mode].filter(Boolean).join(' · ')}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
