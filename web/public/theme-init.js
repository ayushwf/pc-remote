// Applies the saved colour theme before the first paint (no flash of the wrong theme).
// A same-origin file rather than an inline script, so the strict Content-Security-Policy stays intact.
(() => {
  let theme = 'dark';
  try {
    if (window.localStorage.getItem('pcr-theme') === 'light') theme = 'light';
  } catch {
    // Storage can be unavailable (private mode); dark is the default.
  }
  document.documentElement.setAttribute('data-theme', theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#f2f4fb' : '#05060b');
})();
