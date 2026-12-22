/**
 * Apply a connected `<style>` element's rules when CSP refused them.
 *
 * Content scripts may inline styles anywhere, but the same surfaces also run in
 * the extension's own reader page, whose `style-src 'self'` leaves the element
 * without a sheet. Constructed stylesheets are not subject to that directive.
 *
 * @param {HTMLStyleElement} style Element already connected to its document.
 * @param {Document|ShadowRoot} root Tree the rules apply to.
 * @returns {function(): void} Removes the adopted rules; a no-op when none were needed.
 */
export function adoptBlockedStyles(style, root) {
  if (style.sheet || typeof CSSStyleSheet !== 'function' || !('adoptedStyleSheets' in root)) {
    return () => {};
  }
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(style.textContent);
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  return () => {
    root.adoptedStyleSheets = [...root.adoptedStyleSheets].filter((item) => item !== sheet);
  };
}
