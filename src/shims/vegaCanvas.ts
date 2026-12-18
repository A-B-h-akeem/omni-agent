// The extension host never draws Vega charts (the Views webview does), so the
// Node canvas backend is replaced with a no-op. The real vega-canvas uses
// top-level await, which cannot be bundled as CommonJS.
export function canvas(): null {
  return null;
}
export function image(): null {
  return null;
}
