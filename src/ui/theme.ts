import { storage } from '../core/storage';

/** system follows the OS; light and dark are explicit overrides saved on this device. */
export type ThemeMode = 'system' | 'light' | 'dark';
const KEY = 'voip.theme';
const NEXT: Record<ThemeMode, ThemeMode> = { system: 'light', light: 'dark', dark: 'system' };
const LABEL: Record<ThemeMode, string> = { system: 'Auto', light: 'Light', dark: 'Dark' };

export function themeMode(): ThemeMode {
  const v = storage.get<string>(KEY, 'system');
  return v === 'light' || v === 'dark' ? v : 'system';
}

export function applyTheme(mode: ThemeMode = themeMode()): void {
  const root = document.documentElement;
  if (mode === 'system') delete root.dataset.theme;
  else root.dataset.theme = mode;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', mode === 'light' ? '#f4f6f9' : '#0b1016');
}

/** Advances system → light → dark → system, applies it, and returns the new mode. */
export function cycleTheme(): ThemeMode {
  const next = NEXT[themeMode()];
  storage.set(KEY, next);
  applyTheme(next);
  return next;
}

export function themeLabel(): string {
  return `Theme · ${LABEL[themeMode()]}`;
}

export const themeIcon = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`;
