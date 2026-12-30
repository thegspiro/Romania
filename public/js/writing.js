/**
 * The writing page: the essay's text shown the way it will read.
 *
 * Headings look like headings, linked names are underlined, and every citation
 * or note is its raised number, with the notes themselves at the foot of the
 * page as they will print. The text underneath is still Markdown.
 *
 * The form's textarea stays the one holder of the text. This page mirrors it:
 * typing here writes there, and a change made there -- by the reference
 * picker, the panel beside the text, or a browser restoring the form -- shows
 * up here. So autosave, saving, the picker and the panel need to know nothing
 * about this file, and if it fails to load the textarea is simply still there.
 *
 * The editor lives in a shadow root because CodeMirror writes its own style
 * rules. In the page proper the content policy refuses them; a shadow root
 * takes them as constructed style sheets, and the policy stays as it is.
 */
(function () {
  'use strict';

  var kit = window.WritingKit;
  var form = document.querySelector('form[data-writing]');
  var textarea = document.getElementById('bodyMarkdown');
  var host = document.getElementById('writing-page');
  if (!kit || !form || !textarea || !host || !host.attachShadow) return;

  var Decoration = kit.Decoration;
  var notesSection = document.getElementById('writing-notes');
  var notesList = document.getElementById('writing-notes-list');
  var referenceBar = document.getElementById('reference-bar');
  var switcher = document.getElementById('view-switch');
  var editorBox = document.querySelector('[data-editor]');
  var csrf = editorBox.getAttribute('data-csrf') || '';
  var previewUrl = editorBox.getAttribute('data-preview-url') || '/admin/essays/preview';

  // --- What the server knows and the text does not ---------------------------

  // Titles for links written without wording, cited sources that do not exist,
  // and how many footnotes each timeline adds. All arrive with the footnotes.
  // `editing` is ours: whether marks are spelled out or kept small.
  var setKnown = kit.StateEffect.define();

  // --- Widgets ---------------------------------------------------------------

  /** A small piece of text standing in for a code. */
  function mark(className, text, label, token) {
    return Decoration.replace({
      widget: new Mark(className, text, label, token),
    });
  }

  class Mark extends kit.WidgetType {
    constructor(className, text, label, token) {
      super();
      this.className = className;
      this.text = text;
      this.label = label;
      this.token = token;
    }
    eq(other) {
      return (
        other.className === this.className &&
        other.text === this.text &&
        other.label === this.label &&
        other.token === this.token
      );
    }
    toDOM() {
      var element = document.createElement(this.className === 'number' ? 'sup' : 'span');
      element.className = 'w-' + this.className;
      element.textContent = this.text;
      if (this.label) {
        element.setAttribute('aria-label', this.label);
        element.setAttribute('role', 'button');
      }
      if (this.token) element.setAttribute('data-token', this.token);
      return element;
    }
    ignoreEvent() {
      return false;
    }
  }

  // --- From text to page -----------------------------------------------------

  function build(state, known) {
    var tokens = kit.scanProse(state.doc.toString(), known.missing, known.timelineNotes);
    return dress(state, tokens, known);
  }

  /** Whether the cursor or selection reaches the range, edges included. */
  function touched(state, from, to) {
    return state.selection.ranges.some(function (range) {
      return range.from <= to && range.to >= from;
    });
  }

  /** The caret is strictly within: editing it rather than passing beside it. */
  function inside(state, from, to) {
    var head = state.selection.main.head;
    return head > from && head < to;
  }

  function dress(state, tokens, known) {
    var shown = [];
    // Ranges the caret steps over and a deletion takes whole.
    var solid = [];
    var closedUntil = -1;

    function hide(from, to) {
      if (from === to) return;
      var range = Decoration.replace({}).range(from, to);
      shown.push(range);
      solid.push(range);
    }
    function stand(from, to, decoration) {
      var range = decoration.range(from, to);
      shown.push(range);
      solid.push(range);
    }

    tokens.forEach(function (token) {
      // Inside a note that is showing only its number, nothing else shows.
      if (token.to <= closedUntil) return;

      switch (token.type) {
        case 'cite':
          stand(
            token.from,
            token.to,
            mark('number', String(token.number), 'Footnote ' + token.number, 'cite'),
          );
          break;

        case 'note':
          if (inside(state, token.from + 1, token.to)) {
            stand(
              token.from,
              token.from + 2,
              mark('note-label', token.number ? 'Note ' + token.number : 'Note'),
            );
            if (token.to - 1 > token.from + 2) {
              shown.push(Decoration.mark({ class: 'w-note' }).range(token.from + 2, token.to - 1));
            }
            stand(token.to - 1, token.to, mark('note-end', '\u2009'));
          } else {
            closedUntil = token.to;
            stand(
              token.from,
              token.to,
              mark(
                'number',
                token.number ? String(token.number) : '\u2217',
                token.number ? 'Note ' + token.number : 'Empty note',
                'note',
              ),
            );
          }
          break;

        case 'mark':
          stand(
            token.from,
            token.to,
            known.editing || token.kind === 'source-needed'
              ? mark(
                  'flag w-' + token.kind,
                  kit.MARK_LABELS[token.kind],
                  'Mark: ' + kit.MARK_LABELS[token.kind],
                  'mark',
                )
              : mark(
                  'dot w-' + token.kind,
                  token.kind === 'come-back' ? '\u21a9' : '\u270e',
                  'Mark: ' + kit.MARK_LABELS[token.kind],
                  'mark',
                ),
          );
          break;

        case 'claim':
          stand(
            token.from,
            token.to,
            known.editing
              ? mark('flag w-claim', 'Claim', 'Your claim', 'mark')
              : mark('dot w-claim', '\u25c7', 'Your claim', 'mark'),
          );
          break;

        case 'cite-in-note':
          stand(
            token.from,
            token.to,
            mark(
              'chip',
              (known.titles['source:' + token.slug] || token.slug.replace(/-/g, ' ')) +
                (token.pages ? ', ' + token.pages : ''),
            ),
          );
          break;

        case 'missing':
          stand(token.from, token.to, mark('missing', 'No such source: ' + token.slug));
          break;

        case 'mention':
          if (token.textFrom === token.textTo) {
            stand(
              token.from,
              token.to,
              mark('link', known.titles[token.key] || token.key.split(':')[1].replace(/-/g, ' ')),
            );
          } else {
            hide(token.from, token.textFrom);
            shown.push(Decoration.mark({ class: 'w-link' }).range(token.textFrom, token.textTo));
            hide(token.textTo, token.to);
          }
          break;

        case 'heading':
          shown.push(
            Decoration.line({ class: 'w-heading w-heading-' + token.level }).range(token.from),
          );
          hide(token.from, token.textFrom);
          break;

        case 'quote':
          shown.push(Decoration.line({ class: 'w-quote' }).range(token.from));
          hide(token.from, token.textFrom);
          break;

        case 'strong':
        case 'em':
          shown.push(
            Decoration.mark({ class: 'w-' + token.type }).range(token.textFrom, token.textTo),
          );
          // The marks come back while the caret is at them, because that is
          // the only way to see which side of them typing will land on.
          if (touched(state, token.from, token.to)) {
            shown.push(Decoration.mark({ class: 'w-faint' }).range(token.from, token.textFrom));
            shown.push(Decoration.mark({ class: 'w-faint' }).range(token.textTo, token.to));
          } else {
            shown.push(Decoration.replace({}).range(token.from, token.textFrom));
            shown.push(Decoration.replace({}).range(token.textTo, token.to));
          }
          break;

        case 'gap': {
          // The blank line between paragraphs is spacing, not a line to be on.
          if (inside(state, token.from, token.to)) break;
          var line = state.doc.lineAt(token.from + 1);
          while (line.to < token.to) {
            shown.push(Decoration.line({ class: 'w-gap' }).range(line.from));
            line = state.doc.line(line.number + 1);
          }
          break;
        }

        case 'block': {
          var first = state.doc.lineAt(token.from).number;
          var last = state.doc.lineAt(Math.max(token.to - 1, token.from)).number;
          for (var n = first; n <= last; n += 1) {
            shown.push(Decoration.line({ class: 'w-block' }).range(state.doc.line(n).from));
          }
          break;
        }
      }
    });

    return {
      known: known,
      tokens: tokens,
      shown: Decoration.set(shown, true),
      solid: Decoration.set(solid, true),
    };
  }

  var page = kit.StateField.define({
    create: function (state) {
      return build(state, {
        titles: {},
        missing: new Set(),
        timelineNotes: [],
        editing: false,
      });
    },
    update: function (value, transaction) {
      var known = value.known;
      transaction.effects.forEach(function (effect) {
        if (effect.is(setKnown)) known = Object.assign({}, known, effect.value);
      });
      if (transaction.docChanged || known !== value.known) return build(transaction.state, known);
      if (transaction.selection) return dress(transaction.state, value.tokens, known);
      return value;
    },
    provide: function (field) {
      return [
        kit.EditorView.decorations.from(field, function (value) {
          return value.shown;
        }),
        kit.EditorView.atomicRanges.of(function (view) {
          return view.state.field(field).solid;
        }),
      ];
    },
  });

  function gapAt(state, position) {
    return state.field(page).tokens.find(function (token) {
      return token.type === 'gap' && token.from < position && position < token.to;
    });
  }

  // --- Deleting what cannot be seen ------------------------------------------

  /**
   * Codes are invisible here, so deleting half of one must never happen.
   *
   * Touching a link's hidden code removes the link and keeps the wording, as a
   * word processor does. Touching a paragraph gap joins the two paragraphs.
   */
  function wholeCodes(transaction) {
    if (!transaction.docChanged) return transaction;
    var deleting = transaction.isUserEvent('delete');
    if (!deleting && !transaction.isUserEvent('input')) return transaction;
    var state = transaction.startState;
    var head = state.selection.main.head;
    var cuts = [];
    // What is typed or pasted over a selection takes the place of the cut.
    var typed = null;
    transaction.changes.iterChanges(function (from, to, _a, _b, inserted) {
      if (inserted.length > 0) typed = { at: from, text: inserted };
      cuts.push({ from: from, to: to });
    });
    if (deleting ? typed !== null : cuts.length !== 1 || cuts[0].from === cuts[0].to) {
      return transaction;
    }

    var extra = [];
    var caret = null;
    var insert = null;
    state.field(page).tokens.forEach(function (token) {
      cuts.forEach(function (cut) {
        var overlaps = cut.from < token.to && cut.to > token.from;
        var covers = cut.from <= token.from && cut.to >= token.to;
        if (!overlaps || covers) return;

        if (token.type === 'gap' && deleting) {
          extra.push({ from: token.from, to: token.to });
          if (head > token.from && head < token.to) {
            // An emptied paragraph between two others: take it away, and leave
            // the others apart.
            insert = { from: token.from, to: token.to, insert: '\n\n' };
            caret = cut.to <= head ? token.from : token.from + 2;
          }
        }
        if (token.type === 'mention' && token.textFrom < token.textTo) {
          if (cut.from >= token.textFrom && cut.to <= token.textTo) return;
          extra.push({ from: token.from, to: token.textFrom });
          extra.push({ from: token.textTo, to: token.to });
        }
        if (token.type === 'note' && (cut.from < token.from + 2 || cut.to > token.to - 1)) {
          extra.push({ from: token.from, to: token.from + 2 });
          extra.push({ from: token.to - 1, to: token.to });
        }
      });
    });

    if (insert !== null) {
      return [
        {
          changes: insert,
          selection: { anchor: caret },
          userEvent: 'delete',
          scrollIntoView: true,
        },
      ];
    }
    if (extra.length === 0) return transaction;

    // Overlapping cuts are merged, because a change may not name text twice.
    var merged = [];
    cuts
      .concat(extra)
      .sort(function (a, b) {
        return a.from - b.from;
      })
      .forEach(function (cut) {
        var last = merged[merged.length - 1];
        if (last && cut.from <= last.to) last.to = Math.max(last.to, cut.to);
        else merged.push({ from: cut.from, to: cut.to });
      });
    var place = typed
      ? merged.find(function (cut) {
          return cut.from <= typed.at && typed.at <= cut.to;
        })
      : null;
    if (place) place.insert = typed.text;
    var changes = state.changes(merged);
    // After what was typed, or where the cut was.
    var end = place
      ? changes.mapPos(place.from, -1) + typed.text.length
      : changes.mapPos(cuts[0].from);
    return [
      {
        changes: changes,
        selection: { anchor: end },
        userEvent: deleting ? 'delete' : 'input',
        scrollIntoView: true,
      },
    ];
  }

  /** Keeps a click or an arrow from parking the caret between paragraphs. */
  function outOfGaps(transaction) {
    if (transaction.docChanged || !transaction.selection) return transaction;
    var state = transaction.startState;
    var old = state.selection.main.head;
    var range = transaction.newSelection.main;
    var gap = gapAt(state, range.head);
    if (!gap || gapAt(state, old) === gap) return transaction;
    var head = range.head > old && old >= gap.from - 1 && old <= gap.from ? gap.to : gap.from;
    if (old >= gap.to) head = gap.from;
    return [
      {
        selection: { anchor: range.empty ? head : range.anchor, head: head },
        userEvent: 'select',
        scrollIntoView: true,
      },
    ];
  }

  // --- Keys ------------------------------------------------------------------

  /** Up and down, past the spacing between paragraphs. */
  function vertical(forward, extend) {
    return function (view) {
      var start = view.state.selection.main;
      var range = start;
      if (!extend && !start.empty) {
        range = kit.EditorSelection.cursor(forward ? start.to : start.from);
      }
      var guard = 0;
      do {
        var next = view.moveVertically(range, forward);
        if (next.head === range.head) break;
        range = next;
        guard += 1;
      } while (gapAt(view.state, range.head) && guard < 20);
      if (gapAt(view.state, range.head)) return true;
      view.dispatch({
        selection: kit.EditorSelection.create([
          extend
            ? kit.EditorSelection.range(start.anchor, range.head, range.goalColumn)
            : kit.EditorSelection.cursor(range.head, range.assoc, undefined, range.goalColumn),
        ]),
        scrollIntoView: true,
        userEvent: 'select',
      });
      return true;
    };
  }

  var LIST = /^(\s*)(?:([-*+])|(\d{1,4})([.)]))(\s+)/;

  /** Enter starts a paragraph, a list item, or steps out of a note. */
  function enter(view) {
    var state = view.state;
    var range = state.selection.main;
    var line = state.doc.lineAt(range.head);
    var around = state.field(page).tokens.filter(function (token) {
      return token.from <= range.head && token.to >= range.head;
    });

    if (
      around.some(function (token) {
        return token.type === 'block' && range.head < token.to;
      })
    ) {
      return false;
    }

    var note = around.find(function (token) {
      return token.type === 'note' && range.head > token.from && range.head < token.to;
    });
    if (note) {
      view.dispatch({ selection: { anchor: note.to }, userEvent: 'select' });
      return true;
    }

    // An empty paragraph is already where the next one would start.
    if (range.empty && line.length === 0 && line.number > 1) return true;

    var item = LIST.exec(line.text);
    var insert = '\n\n';
    if (item && range.head >= line.from + item[0].length) {
      if (line.text.trim() === item[0].trim()) {
        view.dispatch({
          changes: { from: line.from, to: line.to, insert: line.number > 1 ? '\n' : '' },
          selection: { anchor: line.from + (line.number > 1 ? 1 : 0) },
          userEvent: 'input',
        });
        return true;
      }
      insert =
        '\n' + item[1] + (item[2] ? item[2] : String(Number(item[3]) + 1) + item[4]) + item[5];
    }

    // Splitting a paragraph should not leave a space hanging at the start.
    var to = range.to;
    while (to < line.to && state.doc.sliceString(to, to + 1) === ' ') to += 1;
    view.dispatch({
      changes: { from: range.from, to: to, insert: insert },
      selection: { anchor: range.from + insert.length },
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  }

  // --- Formatting ------------------------------------------------------------

  function emphasise(type, marks) {
    return function (view) {
      var range = view.state.selection.main;
      var current = view.state.field(page).tokens.find(function (token) {
        return token.type === type && token.from <= range.from && token.to >= range.to;
      });
      if (current) {
        view.dispatch({
          changes: [
            { from: current.from, to: current.textFrom },
            { from: current.textTo, to: current.to },
          ],
          userEvent: 'input',
        });
      } else {
        // Markdown does not read "* word*" as emphasis, so a selection that
        // caught the space beside a word is trimmed to the word.
        var text = view.state.sliceDoc(range.from, range.to);
        var from = range.from + (text.length - text.trimStart().length);
        var to = Math.max(range.to - (text.length - text.trimEnd().length), from);
        view.dispatch({
          changes: [
            { from: from, insert: marks },
            { from: to, insert: marks },
          ],
          selection: { anchor: from + marks.length, head: to + marks.length },
          userEvent: 'input',
        });
      }
      view.focus();
      return true;
    };
  }

  function linePrefix(type, next) {
    return function (view) {
      var line = view.state.doc.lineAt(view.state.selection.main.head);
      var current = view.state.field(page).tokens.find(function (token) {
        return (token.type === 'heading' || token.type === 'quote') && token.from === line.from;
      });
      var end = current ? current.textFrom : line.from;
      view.dispatch({
        changes: {
          from: line.from,
          to: end,
          insert: next(current && current.type === type ? current : null),
        },
        userEvent: 'input',
      });
      view.focus();
      return true;
    };
  }

  var commands = {
    italic: emphasise('em', '*'),
    bold: emphasise('strong', '**'),
    // Section heading, then a smaller one, then ordinary text again. A single
    // `#` is left to the title the page already prints.
    heading: linePrefix('heading', function (current) {
      if (!current) return '## ';
      return current.level === 2 ? '### ' : '';
    }),
    quotation: linePrefix('quote', function (current) {
      return current ? '' : '> ';
    }),
  };

  // --- Pasting ---------------------------------------------------------------

  /** Word and web pages put one line break between paragraphs; Markdown needs two. */
  function paste(event, view) {
    var data = event.clipboardData;
    if (!data || data.types.indexOf('text/html') === -1) return false;
    var text = data.getData('text/plain').replace(/\r\n?/g, '\n');
    if (text.indexOf('\n') === -1 || /\n[ \t]*\n/.test(text)) return false;
    event.preventDefault();
    view.dispatch(view.state.replaceSelection(text.trim().replace(/\n+/g, '\n\n')), {
      userEvent: 'input.paste',
      scrollIntoView: true,
    });
    return true;
  }

  // --- Mirroring the textarea ------------------------------------------------

  var mirroring = false;

  function announce(name) {
    textarea.dispatchEvent(new Event(name, { bubbles: true }));
  }

  function toTextarea(update) {
    if (mirroring) return;
    var range = update.state.selection.main;
    mirroring = true;
    if (update.docChanged) textarea.value = update.state.doc.toString();
    if (update.docChanged || update.selectionSet) {
      textarea.setSelectionRange(range.from, range.to);
    }
    if (update.docChanged) announce('input');
    else if (update.selectionSet) announce('editor:moved');
    mirroring = false;

    if (update.docChanged) scheduleNotes();
    if (update.docChanged || update.selectionSet) highlight();
  }

  /** The smallest change that turns one text into the other. */
  function difference(before, after) {
    var start = 0;
    var limit = Math.min(before.length, after.length);
    while (start < limit && before.charCodeAt(start) === after.charCodeAt(start)) start += 1;
    var end = 0;
    while (
      end < limit - start &&
      before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)
    ) {
      end += 1;
    }
    return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
  }

  function fromTextarea() {
    if (mirroring) return;
    var before = view.state.doc.toString();
    var anchor = textarea.selectionStart;
    var head = textarea.selectionEnd;
    mirroring = true;
    view.dispatch({
      changes: before === textarea.value ? undefined : difference(before, textarea.value),
      selection: { anchor: anchor, head: head },
      scrollIntoView: true,
    });
    mirroring = false;
    scheduleNotes();
    highlight();
    if (!host.hidden) view.focus();
  }

  // --- The page itself -------------------------------------------------------

  var theme = kit.EditorView.theme({
    '&': { color: 'var(--ink)', fontSize: '1.1875rem' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--serif)', lineHeight: '1.7', overflowX: 'visible' },
    '.cm-content': {
      padding: '0.5rem 0 3rem',
      minHeight: '18rem',
      caretColor: 'var(--accent)',
    },
    '.cm-line': { padding: '0' },
    '.cm-placeholder': { color: 'var(--ink-muted)' },
    '.w-gap': { fontSize: '0.55rem', lineHeight: '1.6' },
    '.w-heading': { fontWeight: '700', lineHeight: '1.3', paddingTop: '0.6rem' },
    '.w-heading-1': { fontSize: '1.6em' },
    '.w-heading-2': { fontSize: '1.35em' },
    '.w-heading-3': { fontSize: '1.15em' },
    '.w-heading-4, .w-heading-5, .w-heading-6': { fontStyle: 'italic' },
    '.w-quote': { paddingLeft: '2rem' },
    '.w-strong': { fontWeight: '700' },
    '.w-em': { fontStyle: 'italic' },
    '.w-faint': { color: 'var(--ink-muted)', fontWeight: '400', fontStyle: 'normal' },
    '.w-link': { textDecoration: 'underline', textDecorationColor: 'var(--ink-muted)' },
    '.w-number': {
      color: 'var(--accent)',
      fontWeight: '700',
      fontSize: '0.7em',
      lineHeight: '0',
      padding: '0 0.15em',
      cursor: 'pointer',
    },
    '.w-note': {
      fontFamily: 'var(--sans)',
      fontSize: '0.85em',
      background: 'var(--accent-soft)',
      padding: '0.1em 0',
    },
    '.w-note-label': {
      fontFamily: 'var(--sans)',
      fontSize: '0.75em',
      fontWeight: '700',
      color: 'var(--accent)',
      background: 'var(--accent-soft)',
      padding: '0.15em 0.5em',
    },
    '.w-note-end': { background: 'var(--accent-soft)', fontSize: '0.85em' },
    '.w-chip': { textDecoration: 'underline', textDecorationStyle: 'dotted' },
    '.w-missing': {
      fontFamily: 'var(--sans)',
      fontSize: '0.75em',
      color: 'var(--warn)',
      border: '1px dashed var(--warn)',
      padding: '0 0.35em',
    },
    '.w-flag': {
      fontFamily: 'var(--sans)',
      fontSize: '0.75em',
      fontWeight: '700',
      color: 'var(--ink)',
      border: '1px solid var(--ink-muted)',
      padding: '0.05em 0.4em',
      cursor: 'pointer',
    },
    '.w-flag.w-source-needed': { color: 'var(--warn)', border: '1px dashed var(--warn)' },
    '.w-dot': { color: 'var(--ink-muted)', fontSize: '0.8em', cursor: 'pointer' },
    '.w-block': {
      fontFamily: 'var(--mono)',
      fontSize: '0.875rem',
      background: 'var(--accent-soft)',
    },
  });

  /**
   * The height of the bar that stays at the top while the text scrolls: the save
   * bar on a wide screen, the tools on a phone. The cursor is kept clear of it.
   */
  function barHeight() {
    var bars = document.querySelectorAll('.writing-bar, .writing-tools');
    for (var i = 0; i < bars.length; i += 1) {
      if (window.getComputedStyle(bars[i]).position === 'sticky') return bars[i].offsetHeight + 8;
    }
    return 0;
  }

  var view = new kit.EditorView({
    state: kit.EditorState.create({
      doc: textarea.value,
      extensions: [
        page,
        kit.history(),
        kit.EditorState.transactionFilter.of(wholeCodes),
        kit.EditorState.transactionFilter.of(outOfGaps),
        kit.keymap.of([
          { key: 'Enter', run: enter },
          { key: 'ArrowDown', run: vertical(true, false), shift: vertical(true, true) },
          { key: 'ArrowUp', run: vertical(false, false), shift: vertical(false, true) },
          { key: 'Mod-i', run: commands.italic, preventDefault: true },
          { key: 'Mod-b', run: commands.bold, preventDefault: true },
        ]),
        kit.keymap.of(kit.historyKeymap),
        kit.keymap.of(kit.defaultKeymap),
        kit.EditorView.lineWrapping,
        kit.EditorView.scrollMargins.of(function () {
          return { top: barHeight() };
        }),
        kit.EditorView.contentAttributes.of({
          'aria-label': 'Text',
          spellcheck: 'true',
          autocapitalize: 'sentences',
          autocorrect: 'on',
          lang: document.getElementById('language')
            ? document.getElementById('language').value || 'en'
            : 'en',
        }),
        kit.placeholder('Start writing'),
        kit.EditorView.domEventHandlers({
          paste: paste,
          focus: function () {
            announce('focus');
          },
          mousedown: function (event, editor) {
            var target = event.target.closest && event.target.closest('[data-token]');
            if (!target) return false;
            var at = editor.posAtDOM(target);
            var token = editor.state.field(page).tokens.find(function (candidate) {
              return candidate.from === at;
            });
            if (!token) return false;
            event.preventDefault();
            if (token.type === 'mark') openMark(token.code);
            else if (token.type === 'claim') {
              textarea.dispatchEvent(
                new CustomEvent('claim:open', { detail: { code: token.code, focus: true } }),
              );
            } else if (token.type === 'note') openNote(token);
            else openCitation(token.number);
            return true;
          },
        }),
        kit.EditorView.updateListener.of(toTextarea),
        theme,
      ],
    }),
    parent: host.attachShadow({ mode: 'open' }),
    root: host.shadowRoot,
  });

  textarea.addEventListener('input', fromTextarea);

  // --- The notes at the foot -------------------------------------------------

  var notesTimer = null;
  var notesRequest = 0;
  var openNumber = 0;

  function scheduleNotes() {
    window.clearTimeout(notesTimer);
    notesTimer = window.setTimeout(loadNotes, 700);
  }

  function loadNotes() {
    var body = new URLSearchParams();
    body.set('_csrf', csrf);
    body.set('bodyMarkdown', view.state.doc.toString());
    notesRequest += 1;
    var mine = notesRequest;

    fetch(previewUrl, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-CSRF-Token': csrf,
        Accept: 'application/json',
      },
      body: body.toString(),
    })
      .then(function (response) {
        if (!response.ok) throw new Error('refused');
        return response.json();
      })
      .then(function (result) {
        if (mine !== notesRequest) return;
        view.dispatch({
          effects: setKnown.of({
            titles: result.titles || {},
            missing: new Set(result.missing || []),
            timelineNotes: result.timelineNotes || [],
          }),
        });
        knownNotes(result.markNotes || {});
        // A page number being typed is not swept away by its own arrival.
        if (notesList.contains(document.activeElement)) return;
        renderNotes(result.footnotes || []);
      })
      .catch(function () {
        // The next pause in typing asks again; the numbers stay right without.
      });
  }

  function renderNotes(footnotes) {
    notesList.textContent = '';
    notesSection.hidden = footnotes.length === 0;
    footnotes.forEach(function (note) {
      var item = document.createElement('li');
      item.setAttribute('data-number', String(note.number));
      var text = document.createElement('div');
      // Built by the server's own renderer with raw HTML disabled, exactly as
      // the preview is.
      text.innerHTML = note.html;
      var edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'link-button';
      edit.textContent = 'Edit';
      edit.setAttribute('aria-label', 'Edit footnote ' + note.number);
      edit.addEventListener('click', function () {
        var token = footnote(note.number);
        if (!token) return;
        if (token.type === 'note') openNote(token);
        else openCitation(note.number);
      });
      var row = document.createElement('div');
      row.className = 'note-row';
      row.appendChild(text);
      // A timeline's footnotes are written in the accounts of its events.
      if (footnote(note.number)) row.appendChild(edit);
      item.appendChild(row);
      notesList.appendChild(item);
    });
    if (openNumber > 0) showFields(openNumber, false);
    highlight();
  }

  /** Footnote `number`, with every source in it. */
  function footnote(number) {
    var parts = view.state.field(page).tokens.filter(function (token) {
      return (token.type === 'cite' || token.type === 'note') && token.number === number;
    });
    if (parts.length < 2) return parts[0];
    // A private mark between two citations keeps them apart in the text. They
    // are still one note on the page.
    return Object.assign({}, parts[0], {
      items: parts.flatMap(function (token) {
        return token.items || [];
      }),
    });
  }

  function noteItem(number) {
    return notesList.querySelector('[data-number="' + number + '"]');
  }

  function highlight() {
    var head = view.state.selection.main.head;
    var current = view.state.field(page).tokens.find(function (token) {
      return (
        (token.type === 'cite' || token.type === 'note') && token.from <= head && token.to >= head
      );
    });
    var number = current ? current.number : openNumber;
    notesList.querySelectorAll('li').forEach(function (item) {
      item.classList.toggle('is-current', item.getAttribute('data-number') === String(number));
    });
  }

  /** A written note is edited where it stands, so Cite and links work in it. */
  function openNote(token) {
    closeFields();
    view.dispatch({ selection: { anchor: token.to - 1 }, scrollIntoView: true });
    view.focus();
  }

  function openCitation(number) {
    openNumber = number;
    showFields(number, true);
    highlight();
  }

  function closeFields() {
    openNumber = 0;
    var open = notesList.querySelector('.note-fields');
    if (open) open.remove();
  }

  function showFields(number, focus) {
    var open = notesList.querySelector('.note-fields');
    if (open) open.remove();
    var item = noteItem(number);
    var token = footnote(number);
    if (!item || !token || token.type !== 'cite') return;

    var fields = document.createElement('div');
    fields.className = 'note-fields';
    token.items.forEach(function (cited, index) {
      var row = document.createElement('div');
      var label = document.createElement('label');
      var title = view.state.field(page).known.titles['source:' + cited.slug] || cited.slug;
      label.textContent = token.items.length > 1 ? title + ', page ' : 'Page ';
      var input = document.createElement('input');
      input.type = 'text';
      input.value = cited.pages;
      input.maxLength = 190;
      label.appendChild(input);
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' || event.key === 'Escape') {
          event.preventDefault();
          if (event.key === 'Escape') input.value = cited.pages;
          else setPages(number, index, input.value);
          closeFields();
          view.focus();
        }
      });
      input.addEventListener('change', function () {
        setPages(number, index, input.value);
      });
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'link-button';
      remove.textContent = token.items.length > 1 ? 'Remove this one' : 'Remove footnote';
      remove.addEventListener('click', function () {
        var now = footnote(number);
        if (!now || !now.items || !now.items[index]) return;
        closeFields();
        view.dispatch({
          changes: { from: now.items[index].from, to: now.items[index].to },
          userEvent: 'input',
        });
        view.focus();
      });
      row.appendChild(label);
      row.appendChild(remove);
      fields.appendChild(row);
    });
    var done = document.createElement('button');
    done.type = 'button';
    done.className = 'link-button';
    done.textContent = 'Done';
    done.addEventListener('click', function () {
      closeFields();
      highlight();
      view.focus();
      scheduleNotes();
    });
    fields.appendChild(done);
    item.appendChild(fields);

    if (focus) {
      item.scrollIntoView({ block: 'nearest' });
      fields.querySelector('input').focus();
      fields.querySelector('input').select();
    }
  }

  function setPages(number, index, value) {
    var token = footnote(number);
    var cited = token && token.items && token.items[index];
    if (!cited) return;
    var pages = value.replace(/[[\]\n|]/g, '').trim();
    var written = '[[cite:' + cited.slug + (pages === '' ? '' : '|' + pages) + ']]';
    if (written === view.state.sliceDoc(cited.from, cited.to)) return;
    view.dispatch({
      changes: { from: cited.from, to: cited.to, insert: written },
      userEvent: 'input',
    });
  }

  // --- Marks -----------------------------------------------------------------

  var marksSection = document.getElementById('open-marks');
  var marksList = document.getElementById('open-marks-list');
  var marksStatus = document.getElementById('open-marks-status');
  // By code. Null until the server has said what is stored, so that an empty
  // box never stands in for a note that has not arrived.
  var markNotes = null;
  var unsaved = {};
  var drawnMarks = '';

  function knownNotes(stored) {
    markNotes = Object.assign({}, stored, unsaved);
    renderMarks();
  }

  function openMarkTokens() {
    return view.state.field(page).tokens.filter(function (token) {
      return token.type === 'mark';
    });
  }

  /** A copied passage carries its mark's code, so `copy` says which one. */
  function findMark(code, copy) {
    return openMarkTokens().filter(function (token) {
      return token.code === code;
    })[copy || 0];
  }

  function saveNote(code, note) {
    unsaved[code] = note;
    markNotes[code] = note;
    var body = new URLSearchParams();
    body.set('_csrf', csrf);
    body.set('note', note);
    fetch(marksSection.getAttribute('data-url') + code, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-CSRF-Token': csrf,
        Accept: 'application/json',
      },
      body: body.toString(),
    })
      .then(function (response) {
        if (!response.ok) throw new Error('refused');
        if (unsaved[code] === note) delete unsaved[code];
        marksStatus.textContent = 'Note saved.';
      })
      .catch(function () {
        marksStatus.textContent =
          'That note could not be saved. It is still in the box: change it to try again.';
      });
  }

  /** Taking a mark out leaves the sentence as if it had never been there. */
  function removeMark(token) {
    var text = view.state.doc;
    var from = token.from;
    var next = text.sliceString(token.to, token.to + 1);
    if (next === '' || /[\s.,;:!?)\]]/.test(next)) {
      while (from > 0 && /[ \t]/.test(text.sliceString(from - 1, from))) from -= 1;
    }
    view.dispatch({
      changes: { from: from, to: token.to },
      selection: { anchor: from },
      scrollIntoView: true,
      userEvent: 'input',
    });
    renderMarks();
    view.focus();
  }

  function markAction(label, about, run) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'link-button';
    button.textContent = label;
    button.setAttribute('aria-label', label + ': ' + about);
    button.addEventListener('click', run);
    return button;
  }

  function renderMarks() {
    if (!marksSection || markNotes === null || marksSection.hidden) return;
    // A note being typed is not swept away; leaving the box draws the list.
    if (marksList.contains(document.activeElement) && document.activeElement.matches('textarea')) {
      return;
    }
    var text = view.state.doc.toString();
    var copies = {};
    var marks = openMarkTokens().map(function (token) {
      copies[token.code] = (copies[token.code] || 0) + 1;
      return {
        kind: token.kind,
        code: token.code,
        copy: copies[token.code] - 1,
        context: kit.markContext(text, token.from),
        note: markNotes[token.code] || '',
      };
    });
    var drawing = JSON.stringify(marks);
    if (drawing === drawnMarks) return;
    drawnMarks = drawing;
    marksList.textContent = '';

    if (marks.length === 0) {
      var empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = 'Nothing marked.';
      marksList.appendChild(empty);
    }

    marks.forEach(function (item) {
      var label = kit.MARK_LABELS[item.kind];
      var about = label + (item.context ? ', after ' + item.context.slice(-60) : '');
      var entry = document.createElement('li');
      entry.setAttribute('data-code', item.code);

      var name = document.createElement('span');
      name.className = 'mark-name mark-' + item.kind;
      name.textContent = label;
      var context = document.createElement('p');
      context.className = 'mark-context';
      context.textContent =
        item.context.length > 90 ? '\u2026' + item.context.slice(-89) : item.context;

      var noteLabel = document.createElement('label');
      noteLabel.className = 'mark-note-field';
      noteLabel.textContent = 'Private note';
      var note = document.createElement('textarea');
      note.rows = 2;
      note.maxLength = 2000;
      note.value = item.note;
      note.addEventListener('change', function () {
        saveNote(item.code, note.value);
      });
      note.addEventListener('blur', function () {
        window.setTimeout(renderMarks, 0);
      });
      noteLabel.appendChild(note);

      var actions = document.createElement('div');
      actions.className = 'material-actions';
      if (item.kind === 'source-needed') {
        actions.appendChild(
          markAction('Choose a source', about, function () {
            var token = findMark(item.code, item.copy);
            if (!token) return;
            view.dispatch({
              selection: { anchor: token.from, head: token.to },
              scrollIntoView: true,
            });
            // The same search as the Cite button, which puts the footnote
            // where the selected mark is.
            document.querySelector('[data-pick="cite"]').click();
          }),
        );
      }
      actions.appendChild(
        markAction('Go to', about, function () {
          var token = findMark(item.code, item.copy);
          if (!token) return;
          view.dispatch({
            effects: kit.EditorView.scrollIntoView(token.from, { y: 'center' }),
            selection: { anchor: token.to },
          });
          view.focus();
        }),
      );
      actions.appendChild(
        markAction('Done', about, function () {
          var token = findMark(item.code, item.copy);
          if (token) removeMark(token);
        }),
      );

      entry.append(name, context, noteLabel, actions);
      marksList.appendChild(entry);
    });
  }

  /** From a mark in the text to its note. */
  function openMark(code) {
    if (!marksSection) return;
    if (marksSection.hidden) show('editing');
    renderMarks();
    var entry = marksList.querySelector('[data-code="' + code + '"]');
    if (!entry) return;
    entry.scrollIntoView({ block: 'nearest' });
    entry.querySelector('textarea').focus();
  }

  // --- Views -----------------------------------------------------------------

  var VIEW = 'writing-view';

  function show(name) {
    var plain = name === 'plain';
    host.hidden = plain;
    textarea.hidden = !plain;
    notesSection.hidden = plain || notesList.childElementCount === 0;
    document.querySelectorAll('[data-page-only]').forEach(function (element) {
      element.hidden = plain;
    });
    document.querySelectorAll('[data-plain-only]').forEach(function (element) {
      element.hidden = !plain;
    });
    // On the page the search opens for one pick and closes again.
    referenceBar.toggleAttribute('data-on-demand', !plain);
    referenceBar.hidden = !plain;
    document.body.classList.toggle('focus-view', name === 'focus');
    switcher.querySelectorAll('button').forEach(function (button) {
      button.setAttribute('aria-pressed', String(button.getAttribute('data-view') === name));
    });
    if (marksSection) marksSection.hidden = name !== 'editing';
    if (!plain) {
      view.dispatch({ effects: setKnown.of({ editing: name === 'editing' }) });
      view.requestMeasure();
    }
    renderMarks();
    try {
      // Focus is for one sitting. Coming back to a page with its menus missing
      // would look broken.
      window.localStorage.setItem(VIEW, name === 'focus' ? 'writing' : name);
    } catch {
      // Storage can be full or switched off; the view still changes.
    }
  }

  switcher.addEventListener('click', function (event) {
    var button = event.target.closest('[data-view]');
    if (!button) return;
    show(button.getAttribute('data-view'));
    if (button.getAttribute('data-view') !== 'plain') view.focus();
  });

  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (document.body.classList.contains('focus-view')) show('writing');
  });

  document.querySelectorAll('[data-format]').forEach(function (button) {
    // Pressing the button must not take the selection away from the text.
    button.addEventListener('mousedown', function (event) {
      event.preventDefault();
    });
    button.addEventListener('click', function () {
      commands[button.getAttribute('data-format')](view);
    });
  });

  var remembered = null;
  try {
    remembered = window.localStorage.getItem(VIEW);
  } catch {
    // As above.
  }
  switcher.hidden = false;
  show(remembered === 'plain' || remembered === 'editing' ? remembered : 'writing');

  // From the list of everything still to finish, to the place itself.
  var wanted = /^#mark-([a-z0-9]{1,16})$/.exec(window.location.hash);
  var wantedMark = wanted && findMark(wanted[1]);
  if (wantedMark) {
    show('editing');
    view.dispatch({
      effects: kit.EditorView.scrollIntoView(wantedMark.from, { y: 'center' }),
      selection: { anchor: wantedMark.to },
    });
    view.focus();
  }
  // And from the Arguments page, to where a claim is made.
  wanted = /^#claim-([a-z0-9]{1,16})$/.exec(window.location.hash);
  if (wanted) {
    var claimed = view.state.field(page).tokens.find(function (token) {
      return token.type === 'claim' && token.code === wanted[1];
    });
    if (claimed) {
      view.dispatch({
        effects: kit.EditorView.scrollIntoView(claimed.from, { y: 'center' }),
        selection: { anchor: claimed.to },
      });
      view.focus();
      textarea.dispatchEvent(new CustomEvent('claim:open', { detail: { code: claimed.code } }));
    }
  }
  loadNotes();
})();
