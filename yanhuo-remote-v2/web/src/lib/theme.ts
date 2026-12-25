import { useSyncExternalStore } from 'react';

export type Theme = 'dark' | 'light' | 'system';

const key = 'yanhuo.theme';
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const listener of listeners) {
    listener();
  }
}

export function currentTheme(): Theme {
  try {
    const value = localStorage.getItem(key);
    if (value === 'system' || value === 'light') return value;
  } catch {
    /* storage disabled */
  }
  return 'dark';
}

export function applyTheme(theme: Theme) {
  const light =
    theme === 'light' ||
    (theme === 'system' &&
      window.matchMedia?.('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', light ? '#ffffff' : '#171717');
}

export function setTheme(theme: Theme) {
  try {
    localStorage.setItem(key, theme);
  } catch {
    /* session only */
  }
  applyTheme(theme);
  notifyListeners();
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTheme(): [Theme, (theme: Theme) => void] {
  const theme = useSyncExternalStore(subscribeTheme, currentTheme, () => 'dark' as Theme);
  return [theme, setTheme];
}

export function initTheme() {
  applyTheme(currentTheme());
  window
    .matchMedia?.('(prefers-color-scheme: light)')
    .addEventListener?.('change', () => applyTheme(currentTheme()));
  window.addEventListener?.('storage', (event) => {
    if (event.key === key || event.key === null) {
      applyTheme(currentTheme());
      notifyListeners();
    }
  });
}
