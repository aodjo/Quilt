/**
 * Color constants for text and background styling.
 *
 * Provides color options for the format toolbar and color maps
 * for rendering styled content in both light and dark themes.
 */

/** Available text color options with display labels. */
export const TEXT_COLORS = [
  { value: 'default', label: '기본 텍스트' },
  { value: 'gray', label: '회색' },
  { value: 'brown', label: '갈색' },
  { value: 'orange', label: '주황색' },
  { value: 'yellow', label: '노란색' },
  { value: 'green', label: '초록색' },
  { value: 'blue', label: '파란색' },
  { value: 'purple', label: '보라색' },
  { value: 'pink', label: '분홍색' },
  { value: 'red', label: '빨간색' },
];

/** Available background color options with display labels. */
export const BG_COLORS = [
  { value: 'default', label: '기본 배경' },
  { value: 'gray', label: '회색' },
  { value: 'brown', label: '갈색' },
  { value: 'orange', label: '주황색' },
  { value: 'yellow', label: '노란색' },
  { value: 'green', label: '초록색' },
  { value: 'blue', label: '파란색' },
  { value: 'purple', label: '보라색' },
  { value: 'pink', label: '분홍색' },
];

/** Maps color names to CSS color values for text. */
export const COLOR_MAP: Record<string, string> = {
  default: 'currentColor',
  gray: '#9b9a97',
  brown: '#64473a',
  orange: '#d9730d',
  yellow: '#dfab01',
  green: '#0f7b6c',
  blue: '#0b6e99',
  purple: '#6940a5',
  pink: '#ad1a72',
  red: '#e03e3e',
};

/**
 * Maps color names to CSS background colors for light theme.
 *
 * Uses semi-transparent colors for subtle highlighting.
 */
export const BG_COLOR_MAP: Record<string, string> = {
  default: 'transparent',
  gray: 'rgba(160, 160, 160, 0.4)',
  brown: 'rgba(180, 130, 80, 0.4)',
  orange: 'rgba(255, 180, 100, 0.5)',
  yellow: 'rgba(255, 235, 60, 0.5)',
  green: 'rgba(100, 200, 130, 0.45)',
  blue: 'rgba(100, 180, 255, 0.45)',
  purple: 'rgba(180, 130, 220, 0.45)',
  pink: 'rgba(255, 130, 180, 0.45)',
};

/**
 * Maps color names to CSS background colors for dark theme.
 *
 * Uses more saturated colors for better visibility on dark backgrounds.
 */
export const BG_COLOR_MAP_DARK: Record<string, string> = {
  default: 'transparent',
  gray: 'rgba(140, 140, 140, 0.5)',
  brown: 'rgba(160, 110, 60, 0.55)',
  orange: 'rgba(220, 140, 50, 0.55)',
  yellow: 'rgba(200, 180, 40, 0.55)',
  green: 'rgba(60, 160, 100, 0.55)',
  blue: 'rgba(70, 140, 220, 0.55)',
  purple: 'rgba(150, 100, 200, 0.55)',
  pink: 'rgba(220, 100, 150, 0.55)',
};
