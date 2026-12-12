import path from 'node:path';

/**
 * Locations of bundled files. The build writes main.js to dist/, so everything else is
 * resolved relative to it (works both unpacked and inside app.asar).
 */
const dist = __dirname;

export const paths = {
  mainHtml: path.join(dist, 'renderer', 'index.html'),
  noticeHtml: path.join(dist, 'renderer', 'notice.html'),
  messageHtml: path.join(dist, 'renderer', 'message.html'),
  findHtml: path.join(dist, 'renderer', 'find.html'),
  mainPreload: path.join(dist, 'preload', 'preload.js'),
  noticePreload: path.join(dist, 'preload', 'noticePreload.js'),
  messagePreload: path.join(dist, 'preload', 'messagePreload.js'),
  findPreload: path.join(dist, 'preload', 'findPreload.js'),
  appIcon: path.join(dist, 'assets', 'icon.png'),
  trayIcon: (name: string) => path.join(dist, 'assets', 'tray', name),
};
