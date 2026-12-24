// Theme (system, light, dark) and density, kept in the renderer's local storage and applied
// as data attributes on <html> (see styles/tokens.css).
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export const themes = ['system', 'light', 'dark'] as const;
export const densities = ['comfortable', 'compact'] as const;
export type Theme = (typeof themes)[number];
export type Density = (typeof densities)[number];

interface AppearanceStore {
  theme: Theme;
  density: Density;
  setTheme(theme: Theme): void;
  setDensity(density: Density): void;
}

export const useAppearance = create<AppearanceStore>()(
  persist(
    (set) => ({
      theme: 'system',
      density: 'comfortable',
      setTheme: (theme) => set({ theme }),
      setDensity: (density) => set({ density }),
    }),
    {
      name: 'ael.appearance',
      version: 1,
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<AppearanceStore>;
        return {
          ...current,
          theme: themes.includes(p.theme as Theme) ? (p.theme as Theme) : current.theme,
          density: densities.includes(p.density as Density) ? (p.density as Density) : current.density,
        };
      },
    },
  ),
);

/** Keeps <html data-theme data-density> in step with the store and the system theme. */
export function applyAppearance(): () => void {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  let sentTheme: Theme | null = null;
  const apply = (): void => {
    const { theme, density } = useAppearance.getState();
    // The main process applies the choice to every page, so the Workspace editor follows it.
    if (theme !== sentTheme) {
      sentTheme = theme;
      void window.ael?.app.setTheme(theme);
    }
    const resolved = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme;
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.dataset.density = density;
  };
  apply();
  media.addEventListener('change', apply);
  const off = useAppearance.subscribe(apply);
  return () => {
    media.removeEventListener('change', apply);
    off();
  };
}
