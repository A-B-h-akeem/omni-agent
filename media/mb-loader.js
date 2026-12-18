// Loads the Mediabunny ES module (WebM muxing over WebCodecs) for viz.js.
import * as Mediabunny from './vendor/mediabunny.min.mjs';
// @ts-ignore
window.Mediabunny = Mediabunny;
window.dispatchEvent(new Event('mediabunny-ready'));
