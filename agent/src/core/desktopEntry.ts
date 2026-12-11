/** Quotes a path for the Exec key of a .desktop file (freedesktop Desktop Entry spec). */
export function desktopExecQuote(value: string): string {
  if (/[\n\r]/.test(value)) throw new Error('Invalid executable path');
  // Inside a quoted argument `"`, `` ` ``, `$` and `\` are escaped with a backslash, and the
  // string-level escaping doubles every backslash again (so one literal `\` becomes `\\\\`).
  const escaped = value.replace(/\\/g, '\\\\\\\\').replace(/(["`$])/g, '\\\\$1');
  return `"${escaped}"`;
}
