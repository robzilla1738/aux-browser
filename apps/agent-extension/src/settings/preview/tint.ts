type Tint = {scheme: 'light' | 'dark'; properties: Record<string, string>};

const ink = (lightness: number, hue: number, alpha: number) => `oklch(${lightness}% 0.02 ${hue} / ${alpha}%)`;
const space = (scheme: Tint['scheme'], hue: number): Tint => {
  const line = scheme === 'dark' ? 98.5 : 14.5;
  return {
    scheme,
    properties: {
      '--background': scheme === 'dark' ? `oklch(25% 0.045 ${hue})` : `oklch(95% 0.03 ${hue})`,
      '--web-content-background': scheme === 'dark' ? `oklch(22% 0.04 ${hue})` : `oklch(97% 0.02 ${hue})`,
      '--sidebar': scheme === 'dark' ? `oklch(25% 0.045 ${hue})` : `oklch(95% 0.03 ${hue})`,
      '--card': scheme === 'dark' ? `oklch(29% 0.045 ${hue})` : 'white',
      '--popover': scheme === 'dark' ? `oklch(29% 0.045 ${hue})` : `oklch(98% 0.015 ${hue})`,
      '--muted': ink(line, hue, scheme === 'dark' ? 15 : 5),
      '--secondary': ink(line, hue, 8),
      '--accent': ink(line, hue, 10),
      '--border': ink(line, hue, 12),
      '--input': ink(line, hue, 12),
      '--brand': scheme === 'dark' ? `oklch(75% 0.13 ${hue})` : `oklch(45% 0.15 ${hue})`,
      '--brand-content': scheme === 'dark' ? 'oklch(98.5% 0 0)' : 'oklch(14.5% 0 0)',
      '--surface-primary': scheme === 'dark' ? ink(98.5, hue, 8) : 'white',
      '--surface-secondary': scheme === 'dark' ? ink(98.5, hue, 6) : 'rgb(255 255 255 / 85%)',
      '--surface-tertiary': scheme === 'dark' ? ink(98.5, hue, 4) : 'rgb(255 255 255 / 55%)',
    },
  };
};

export const TINTS: Record<string, Tint> = {'A blue Space, dark': space('dark', 255), 'A rose Space, light': space('light', 10)};

/** Writes a tint on the document as the browser does, or takes the last one off. */
export function applyTint(root: HTMLElement, name: string) {
  for (const tint of Object.values(TINTS)) for (const property of Object.keys(tint.properties)) root.style.removeProperty(property);
  root.classList.remove('light', 'dark');
  const tint = TINTS[name];
  if (!tint) return;
  for (const [property, value] of Object.entries(tint.properties)) root.style.setProperty(property, value);
  root.classList.add(tint.scheme);
}
