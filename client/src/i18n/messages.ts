import type { Locale } from './locale';
import ko from './locales/ko.json';
import en from './locales/en.json';

export type MessageMap = Record<string, string>;

export const messages: Record<Locale, MessageMap> = {
  ko: ko as MessageMap,
  en: en as MessageMap,
};
