/** Bundles vendored highlight.js common build and exposes it as window.hljs. */
import hljs from 'highlight.js/lib/common';

type HljsWindow = Window & { hljs?: typeof hljs };
const w = window as HljsWindow;
w.hljs = hljs;
export { hljs };
