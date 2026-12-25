/** Control characters (line breaks, printer escape codes, ...) never belong in a name, a setting or a receipt line. */
export const stripControl = (s: string): string => s.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
