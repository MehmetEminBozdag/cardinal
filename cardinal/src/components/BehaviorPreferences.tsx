import React from 'react';
import { useTranslation } from 'react-i18next';
import { updateUserSettings, useUserSettings } from '../utils/userSettings';
import type { UserSettings } from '../utils/userSettings';

type BooleanKey = {
  [K in keyof UserSettings]: UserSettings[K] extends boolean ? K : never;
}[keyof UserSettings];

const SWITCHES: BooleanKey[] = [
  'liveSearchRefresh',
  'folderSizesInSearch',
  'fadeCloudItems',
  'dailySizeRefresh',
];

const FRESH_OPTIONS = [0, 15, 60, 360, 1440];

/** Settings that apply immediately, without the Save button. */
export function BehaviorPreferences(): React.JSX.Element {
  const { t } = useTranslation();
  const settings = useUserSettings();

  return (
    <div className="preferences-section behavior-preferences">
      <p className="preferences-section__title">{t('preferences.behavior.title')}</p>
      {SWITCHES.map((key) => (
        <div className="preferences-row" key={key}>
          <div className="preferences-row__details">
            <p className="preferences-label">{t(`preferences.behavior.${key}.label`)}</p>
            <p className="preferences-hint">{t(`preferences.behavior.${key}.hint`)}</p>
          </div>
          <div className="preferences-control">
            <label className="preferences-switch">
              <input
                className="preferences-switch__input"
                type="checkbox"
                checked={settings[key]}
                onChange={(event) => updateUserSettings({ [key]: event.target.checked })}
                aria-label={t(`preferences.behavior.${key}.label`)}
              />
              <span className="preferences-switch__track" aria-hidden="true" />
            </label>
          </div>
        </div>
      ))}
      <div className="preferences-row">
        <div className="preferences-row__details">
          <p className="preferences-label">{t('preferences.behavior.sizeScanFresh.label')}</p>
          <p className="preferences-hint">{t('preferences.behavior.sizeScanFresh.hint')}</p>
        </div>
        <div className="preferences-control">
          <select
            className="preferences-field"
            value={settings.sizeScanReuseMinutes}
            onChange={(event) =>
              updateUserSettings({ sizeScanReuseMinutes: Number(event.target.value) })
            }
            aria-label={t('preferences.behavior.sizeScanFresh.label')}
          >
            {FRESH_OPTIONS.map((minutes) => (
              <option key={minutes} value={minutes}>
                {t(`preferences.behavior.sizeScanFresh.options.${minutes}`)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="preferences-row">
        <div className="preferences-row__details">
          <p className="preferences-label">{t('preferences.behavior.sizeUnits.label')}</p>
          <p className="preferences-hint">{t('preferences.behavior.sizeUnits.hint')}</p>
        </div>
        <div className="preferences-control">
          <select
            className="preferences-field"
            value={settings.sizeUnits}
            onChange={(event) =>
              updateUserSettings({ sizeUnits: event.target.value as UserSettings['sizeUnits'] })
            }
            aria-label={t('preferences.behavior.sizeUnits.label')}
          >
            <option value="decimal">{t('preferences.behavior.sizeUnits.decimal')}</option>
            <option value="binary">{t('preferences.behavior.sizeUnits.binary')}</option>
          </select>
        </div>
      </div>
      <div className="preferences-row">
        <div className="preferences-row__details">
          <p className="preferences-label">{t('preferences.behavior.defaultSizeView.label')}</p>
        </div>
        <div className="preferences-control">
          <select
            className="preferences-field"
            value={settings.defaultSizeView}
            onChange={(event) =>
              updateUserSettings({
                defaultSizeView: event.target.value as UserSettings['defaultSizeView'],
              })
            }
            aria-label={t('preferences.behavior.defaultSizeView.label')}
          >
            {(['list', 'treemap', 'columns', 'suggestions'] as const).map((mode) => (
              <option key={mode} value={mode}>
                {t(`sizes.modes.${mode}`)}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}
