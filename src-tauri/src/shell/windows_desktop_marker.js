// WebView2 runs native initialization before the HTML document is parsed.
// This is native desktop styling, not rehearsal proof or IPC authority.
(() => {
  if (window.top !== window) return;
  let rootObserver;
  const attach = () => {
    const root = document.documentElement;
    if (!root || root.localName !== "html") return false;
    rootObserver?.disconnect();
    rootObserver = undefined;
    const ensure = () => {
      if (document.documentElement !== root || !root.isConnected) return;
      if (!root.classList.contains("native-desktop")) root.classList.add("native-desktop");
    };
    // React hydration may restore the HTML class attribute. Preserve every
    // other class and write only when the native marker is absent.
    ensure();
    const classes = new MutationObserver(() => {
      if (document.documentElement !== root || !root.isConnected) {
        classes.disconnect();
        return;
      }
      ensure();
    });
    classes.observe(root, { attributes: true, attributeFilter: ["class"] });
    return true;
  };
  if (!attach() && document.readyState === "loading") {
    rootObserver = new MutationObserver(attach);
    rootObserver.observe(document, { childList: true });
    document.addEventListener("DOMContentLoaded", () => {
      if (rootObserver) {
        // A missing/non-HTML root at completion is not a desktop document.
        rootObserver.disconnect();
        rootObserver = undefined;
        attach();
      }
    }, { once: true });
  }
})();
