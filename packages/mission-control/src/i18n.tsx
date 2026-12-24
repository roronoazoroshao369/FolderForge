import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

export type Locale = 'vi' | 'en';

export const LOCALE_STORAGE_KEY = 'folderforge.locale';

export interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  tx: (vi: string, en: string) => string;
}

function detectInitialLocale(explicit?: Locale): Locale {
  if (explicit === 'vi' || explicit === 'en') return explicit;
  // In Node / SSR unit tests (where window is undefined), default to 'en' so
  // isolated renderToStaticMarkup observation suites remain 100% deterministic.
  if (typeof window === 'undefined') return 'en';
  try {
    const storage = window.localStorage;
    if (storage && typeof storage.getItem === 'function') {
      const saved = storage.getItem(LOCALE_STORAGE_KEY);
      if (saved === 'vi' || saved === 'en') return saved;
    }
  } catch {
    /* ignore storage restrictions */
  }
  return 'vi';
}

const FALLBACK_CONTEXT: I18nContextValue = {
  locale: 'en',
  setLocale: () => undefined,
  tx: (_vi: string, en: string) => en,
};

const I18nContext = createContext<I18nContextValue>(FALLBACK_CONTEXT);

export function I18nProvider(props: { initialLocale?: Locale; children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => detectInitialLocale(props.initialLocale));

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    if (typeof window !== 'undefined') {
      try {
        const storage = window.localStorage;
        if (storage && typeof storage.setItem === 'function') {
          storage.setItem(LOCALE_STORAGE_KEY, next);
        }
      } catch {
        /* ignore storage restrictions */
      }
    }
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const tx = useCallback(
    (vi: string, en: string): string => (locale === 'vi' ? vi : en),
    [locale],
  );

  const value = useMemo<I18nContextValue>(
    () => ({ locale, setLocale, tx }),
    [locale, setLocale, tx],
  );

  return <I18nContext.Provider value={value}>{props.children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export function LocaleSwitch(props: { className?: string }) {
  const { locale, setLocale, tx } = useI18n();
  return (
    <div
      role="group"
      aria-label={tx('Chuyển đổi ngôn ngữ giao diện', 'Interface language switcher')}
      className={
        'inline-flex items-center rounded-[4px] border border-border bg-well p-0.5 font-mono text-[11px] ' +
        (props.className ?? '')
      }
    >
      <button
        type="button"
        onClick={() => setLocale('vi')}
        aria-pressed={locale === 'vi'}
        title="Tiếng Việt"
        className={
          'cursor-pointer rounded-[3px] px-2 py-0.5 transition-colors ' +
          (locale === 'vi'
            ? 'bg-accent-surface text-accent font-semibold'
            : 'text-muted hover:text-fg')
        }
      >
        VI
      </button>
      <button
        type="button"
        onClick={() => setLocale('en')}
        aria-pressed={locale === 'en'}
        title="English"
        className={
          'cursor-pointer rounded-[3px] px-2 py-0.5 transition-colors ' +
          (locale === 'en'
            ? 'bg-accent-surface text-accent font-semibold'
            : 'text-muted hover:text-fg')
        }
      >
        EN
      </button>
    </div>
  );
}
