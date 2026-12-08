export const appearanceKey = 'ad5x-appearance';
export const systemDarkTheme = matchMedia('(prefers-color-scheme: dark)');

export function applyPalette({ theme = 'light', accent = 'mint', density = 'comfortable' } = {}) {
  const { dataset } = document.documentElement;
  dataset.theme = theme === 'system' ? (systemDarkTheme.matches ? 'dark' : 'light') : theme;
  dataset.accent = accent;
  dataset.density = density;
}

export function initializePalette() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(appearanceKey)); } catch {}
  applyPalette(saved ?? undefined);
  if (saved?.theme === 'system') systemDarkTheme.addEventListener('change', () => applyPalette(saved));
}
