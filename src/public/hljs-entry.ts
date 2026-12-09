/** Bundles vendored highlight.js common build and exposes it as window.hljs.
 * No exports here: Bun.build emits a classic script (IIFE) so a plain
 * <script src> tag can execute it. */
import hljs from 'highlight.js/lib/common';

type HljsWindow = Window & { hljs?: typeof hljs };
const w = window as HljsWindow;
w.hljs = hljs;
