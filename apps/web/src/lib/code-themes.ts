/**
 * The colours of code in files, diffs and chat. The diff package's own themes are too faint on
 * a changed line: strings and names at about 2.4:1 in light, comments at 2.1:1 in dark.
 */
export const CODE_THEMES = {
  light: "github-light-high-contrast",
  dark: "github-dark-default",
} as const;

/** The same as the options of a file or diff view. */
export const diffTheme = (themeType: "light" | "dark") => ({ theme: CODE_THEMES, themeType });
