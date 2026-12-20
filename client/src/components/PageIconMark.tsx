import {
  Bell, BookOpen, BriefcaseBusiness, Calendar, Check, Circle, Flag, Folder, Heart, House,
  Lightbulb, MapPin, Rocket, Star, Sun, Target,
} from 'lucide-react';

export const pageGlyphs = {
  star: { Icon: Star, text: '★' },
  heart: { Icon: Heart, text: '♥' },
  check: { Icon: Check, text: '✓' },
  target: { Icon: Target, text: '◎' },
  flag: { Icon: Flag, text: '⚑' },
  folder: { Icon: Folder, text: '▱' },
  calendar: { Icon: Calendar, text: '▦' },
  book: { Icon: BookOpen, text: '▤' },
  briefcase: { Icon: BriefcaseBusiness, text: '▣' },
  bell: { Icon: Bell, text: '♢' },
  lightbulb: { Icon: Lightbulb, text: '◉' },
  rocket: { Icon: Rocket, text: '➚' },
  sun: { Icon: Sun, text: '☀' },
  home: { Icon: House, text: '⌂' },
  pin: { Icon: MapPin, text: '♧' },
  circle: { Icon: Circle, text: '○' },
};

export const pageGlyphColors = {
  default: 'currentColor',
  gray: '#888e97',
  brown: '#a97855',
  red: '#d06b6b',
  orange: '#d0894e',
  yellow: '#b4953a',
  green: '#609a79',
  blue: '#5c8dd1',
  purple: '#a07cce',
  pink: '#c3779e',
};

export function readPageGlyph(icon: string) {
  const result = /^quilt-icon:([a-z]+):([a-z]+)$/.exec(icon);
  if (!result) return;
  const [, name, color] = result;
  if (!Object.hasOwn(pageGlyphs, name) || !Object.hasOwn(pageGlyphColors, color)) return;
  const glyph = pageGlyphs[name as keyof typeof pageGlyphs];
  return { ...glyph, name, color: pageGlyphColors[color as keyof typeof pageGlyphColors] };
}

export function PageIconMark({ icon }: { icon: string }) {
  const glyph = readPageGlyph(icon);
  if (!glyph) return icon;
  const Icon = glyph.Icon;
  return <Icon aria-hidden="true" data-page-glyph={glyph.name} color={glyph.color} size="1em" />;
}
