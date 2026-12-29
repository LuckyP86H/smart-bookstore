import { useSyncExternalStore } from 'react';

const KEY = 'theme';
const system = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

const read = (): boolean => {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored) return stored === 'dark';
  } catch {
    // Storage can be blocked; follow the system instead.
  }
  return system.matches;
};

let dark = read();

const apply = (next: boolean) => {
  dark = next;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  listeners.forEach((l) => l());
};

/** Call before the first render so the page never flashes the wrong theme. */
export const startTheme = () => {
  apply(dark);
  system.addEventListener('change', () => apply(read()));
};

export const toggleTheme = () => {
  try {
    localStorage.setItem(KEY, dark ? 'light' : 'dark');
  } catch {
    // The choice then lasts until the page closes.
  }
  apply(!dark);
};

export const useIsDark = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => dark,
  );
