// The saved theme before the first paint, so a light page doesn't start dark. A file rather than
// an inline script: the Content-Security-Policy allows no inline script. `src/stores/theme.ts`
// takes over once the app runs.
(() => {
  let preference = "dark";
  try {
    preference = JSON.parse(localStorage.getItem("agent-rishi.theme")).state.preference;
  } catch {
    // Nothing saved yet, or not readable: dark.
  }
  const light =
    preference === "light" ||
    (preference === "system" && matchMedia("(prefers-color-scheme: light)").matches);
  document.documentElement.classList.toggle("dark", !light);
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", light ? "#f9fafb" : "#0d0e12");
})();
