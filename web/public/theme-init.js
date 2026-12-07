// Runs in <head> before first paint (a classic script: the CSP allows same-origin scripts,
// not inline ones). Applies the theme the player picked on this device, so a light-theme
// player never sees a dark flash. src/theme.ts takes over once the app loads.
(function () {
  var light = false;
  try {
    var m = localStorage.getItem('jigsaw.theme');
    light = m === 'light' || (m === 'system' && matchMedia('(prefers-color-scheme: light)').matches);
  } catch (e) { /* storage blocked: dark */ }
  var root = document.documentElement;
  root.setAttribute('data-theme', light ? 'light' : 'dark');
  root.style.colorScheme = light ? 'light' : 'dark';
  var bar = document.querySelector('meta[name="theme-color"]');
  if (bar && light) bar.setAttribute('content', '#fcf8fe');
})();
