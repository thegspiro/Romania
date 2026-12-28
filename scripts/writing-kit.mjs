/**
 * What `public/js/writing.js` needs from npm packages and from the server's own
 * reference parser, bundled into one file by `vendor-assets.mjs`.
 *
 * The parser comes from `src/content` rather than being written a second time
 * for the browser: where a note ends and which citations share a number must
 * have one answer on the writing screen, the published page and the PDF.
 */
export { EditorState, EditorSelection, StateEffect, StateField, Prec } from '@codemirror/state';
export { Decoration, EditorView, WidgetType, keymap, placeholder } from '@codemirror/view';
export { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
export { MARK_LABELS, markContext } from '../src/content/marks.ts';
export { quotation, pageRange } from '../src/content/quotation.ts';
export { scanProse } from '../src/content/prose-tokens.ts';
