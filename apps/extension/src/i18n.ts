import type en from "../public/_locales/en/messages.json";

/** A text of `public/_locales` in the browser's language; `$1` in it stands for the first of `values`. */
export const msg = (key: keyof typeof en, ...values: string[]): string => chrome.i18n.getMessage(key, values);
