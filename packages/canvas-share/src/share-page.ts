// The HTML shell of a share page and the policy it runs under. Not in index.ts: a Worker module exports handlers only.

/** The share page's module scripts: `/assets/` comes from the static assets, which send no CORS, and the page needs it. */
export const SHARE_RUNTIME_PREFIX = '/runtime/'
export const RUNTIME_FILE_RE = /^[a-z0-9-]+\.js$/

/**
 * The share page runs a canvas someone else wrote. The CSP sandbox, without `allow-same-origin`, gives the page an opaque
 * origin: its script reaches no other share's storage and acts as no origin the worker or a review project trusts.
 * `'self'` may resolve to that opaque origin, so the sources name the worker's origin instead.
 */
export function sharePageCsp(origin: string, nonce: string): string {
	return [
		'sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads',
		"default-src 'none'",
		`script-src 'nonce-${nonce}' ${origin} blob: https://cdn.jsdelivr.net https://unpkg.com`,
		`style-src 'unsafe-inline' ${origin} https:`,
		`connect-src ${origin}`,
		`img-src ${origin} data: blob: https:`,
		`font-src ${origin} data: https:`,
		`media-src ${origin} data: blob: https:`,
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	].join('; ')
}

/** Applies the stored theme before the first paint; a sandboxed page has no localStorage and follows the system. */
export const THEME_SCRIPT =
	`!function(){var p='auto';try{p=localStorage.getItem('canvas-theme')||p}catch(e){}document.documentElement.dataset.theme=p==='auto'?(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light'):p}()`

/** HTML served at /s/:shareId. Loads runtime bundles + booted client in
 *  shared mode. The `__CANVAS_SHARE__` global is the entry point used by
 *  clientApi.ts to flip into shared mode. */
export function sharedCanvasHtml(shareId: string, nonce: string): string {
	return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Shared Canvas</title>
  <script nonce="${nonce}">${THEME_SCRIPT}</script>
  <link rel="stylesheet" href="/assets/client.css" />
  <link rel="stylesheet" href="https://unpkg.com/@highlightjs/cdn-assets@11.11.1/styles/github-dark-dimmed.min.css" />
  <script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>
  <script nonce="${nonce}">window.__CANVAS_SHARE__ = { shareId: ${JSON.stringify(shareId)}, mode: "shared" };</script>
</head>
<body class="min-h-screen">
  <div id="root"></div>
  <script src="https://unpkg.com/@highlightjs/cdn-assets@11.11.1/highlight.min.js"></script>
  <script src="https://unpkg.com/mermaid@11.4.1/dist/mermaid.min.js"></script>
  <script nonce="${nonce}">mermaid.initialize({ startOnLoad: false, theme: document.documentElement.dataset.theme === 'light' ? 'default' : 'dark' });</script>
  <script nonce="${nonce}" type="importmap">
  {
    "imports": {
      "react": "${SHARE_RUNTIME_PREFIX}preact-compat.js",
      "react-dom": "${SHARE_RUNTIME_PREFIX}preact-compat.js",
      "react-dom/client": "${SHARE_RUNTIME_PREFIX}preact-compat.js",
      "react/jsx-runtime": "${SHARE_RUNTIME_PREFIX}jsx-runtime.js",
      "react/jsx-dev-runtime": "${SHARE_RUNTIME_PREFIX}jsx-runtime.js",
      "#canvas/components": "${SHARE_RUNTIME_PREFIX}components.js",
      "#canvas/runtime": "${SHARE_RUNTIME_PREFIX}runtime.js",
      "@fabrika/annotations/runtime": "${SHARE_RUNTIME_PREFIX}annotations-runtime.js"
    }
  }
  </script>
  <script type="module" src="${SHARE_RUNTIME_PREFIX}client.js"></script>
</body>
</html>`
}
