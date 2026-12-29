/**
 * The prose editor: reference picker, preview, and slug type-ahead.
 *
 * Progressive enhancement. Without JavaScript the textarea is still a working
 * Markdown editor, the slug fields are still text inputs, and every form still
 * saves; what is lost is the convenience of picking a reference, seeing it
 * rendered before publishing, and not having to remember a slug.
 *
 * The picker never asks the author to type the reference syntax. It inserts
 * the text the server tells it to, so how a reference is spelled is defined in
 * exactly one place -- `formatReference` in src/content/references.ts.
 *
 * The editor binds to `[data-editor]` rather than to the essay form's id, so
 * the same enhancement serves the entity forms -- a person's biography and an
 * event's account are prose with references in them for the same reasons an
 * essay is.
 */
(function () {
  'use strict';

  var editor = document.querySelector('[data-editor]');
  if (!editor) return;

  var textarea = document.getElementById(editor.getAttribute('data-editor') || '');
  if (!textarea) return;

  var search = document.getElementById('reference-search');
  var kindSelect = document.getElementById('reference-kind');
  var results = document.getElementById('reference-results');
  var previewButton = document.getElementById('editor-preview');
  var previewPane = document.getElementById('editor-preview-pane');
  var previewBody = document.getElementById('preview-body');
  var previewFootnotes = document.getElementById('preview-footnotes');
  var csrf = editor.getAttribute('data-csrf') || '';
  var previewUrl = editor.getAttribute('data-preview-url') || '/admin/essays/preview';

  // --- Reference picker ----------------------------------------------------

  var searchTimer = null;

  /** Puts the search away again where it was only opened for one pick. */
  function closeSearch() {
    var bar = document.getElementById('reference-bar');
    if (bar && bar.hasAttribute('data-on-demand')) bar.hidden = true;
  }

  function clearResults() {
    if (!results) return;
    results.textContent = '';
    results.hidden = true;
  }

  /** `back` leaves the cursor that many characters before the end. */
  function insertAtCursor(text, back) {
    clearOfReferences();
    var start = textarea.selectionStart;
    var end = textarea.selectionEnd;
    var value = textarea.value;

    textarea.value = value.slice(0, start) + text + value.slice(end);
    var caret = start + text.length - (back || 0);
    textarea.setSelectionRange(caret, caret);
    textarea.focus();
    // Setting `value` fires nothing, and autosave listens for typing.
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** The reference a position is inside of, if it is inside one. */
  function referenceAround(at) {
    // The kind has to follow the brackets: in "^[[[person:x]]" the first is a note's.
    var pattern = /\[\[[a-z_-]+:[^\]\n]*\]\]/g;
    var found;
    while ((found = pattern.exec(textarea.value)) !== null && found.index < at) {
      var end = found.index + found[0].length;
      if (at < end) return { from: found.index, to: end };
    }
    return null;
  }

  /**
   * Moves the selection off the inside of a link, whose code cannot hold
   * another: a cursor goes after the link, a selection takes in all of it.
   */
  function clearOfReferences() {
    var start = textarea.selectionStart;
    var end = textarea.selectionEnd;
    var last = referenceAround(end);
    var first = start === end ? last : referenceAround(start);
    if (last) end = last.to;
    if (first) start = textarea.selectionStart === textarea.selectionEnd ? end : first.from;
    if (first || last) textarea.setSelectionRange(start, end);
  }

  function cite(slug, pages) {
    // A selection was made by somebody, or by a mark waiting for its source.
    var chosen = placed || textarea.selectionStart !== textarea.selectionEnd;
    var at = chosen ? textarea.selectionEnd : textarea.value.length;
    var cleaned = pages.replace(/[[\]\n|]/g, '').trim();
    var code = '[[cite:' + slug + (cleaned === '' ? '' : '|' + cleaned) + ']]';
    var start = textarea.selectionStart;
    if (/^\[\[source-needed:[a-z0-9]+\]\]$/.test(textarea.value.slice(start, at))) {
      // The source a mark was waiting for takes its place. The number goes
      // against the words, after any punctuation, as Chicago sets it.
      while (/[ \t]/.test(textarea.value.charAt(start - 1))) start -= 1;
      var stop = /[.,;:!?]/.test(textarea.value.charAt(at)) ? textarea.value.charAt(at) : '';
      textarea.setSelectionRange(start, at + stop.length);
      insertAtCursor(stop + code);
      return;
    }
    // After a selection, never over it: a citation supports the words.
    textarea.setSelectionRange(at, at);
    insertAtCursor(code);
  }

  /** The page number, asked for where the source was chosen. */
  function askForPages(entry, slug) {
    var open = results.querySelector('.cite-pages');
    if (open) open.remove();
    var row = document.createElement('div');
    row.className = 'cite-pages';
    var label = document.createElement('label');
    label.textContent = 'Page';
    var input = document.createElement('input');
    input.type = 'text';
    input.placeholder = '45 or 45-47';
    input.maxLength = 190;
    label.appendChild(input);
    var add = document.createElement('button');
    add.type = 'button';
    add.textContent = 'Add footnote';

    function finish() {
      cite(slug, input.value);
      if (search) search.value = '';
      clearResults();
      closeSearch();
    }
    add.addEventListener('click', finish);
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        finish();
      }
      if (event.key === 'Escape') row.remove();
    });
    row.appendChild(label);
    row.appendChild(add);
    entry.appendChild(row);
    input.focus();
  }

  function renderResults(items) {
    if (!results) return;
    results.textContent = '';

    if (items.length === 0) {
      var empty = document.createElement('li');
      empty.className = 'reference-empty';
      empty.textContent = 'Nothing found.';
      results.appendChild(empty);
      results.hidden = false;
      return;
    }

    items.forEach(function (item) {
      var entry = document.createElement('li');
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'reference-result';

      // textContent throughout: titles are author-supplied data, never markup.
      var title = document.createElement('span');
      title.className = 'reference-title';
      title.textContent = item.title;

      var meta = document.createElement('span');
      meta.className = 'reference-meta';
      meta.textContent =
        item.kind +
        (item.byline ? ' · ' + item.byline : '') +
        (item.visibility === 'public' ? '' : ' · private');

      button.appendChild(title);
      button.appendChild(meta);

      button.addEventListener('click', function () {
        // A source is cited after the words it supports, with a page. It has
        // no display text, so what a link would show must not go in the page.
        if (item.kind === 'source') {
          askForPages(entry, item.slug);
          return;
        }
        clearOfReferences();
        // A selection becomes the display text, so linking a name already in
        // the prose reads naturally. One already linked is linked anew.
        var selected = textarea.value
          .slice(textarea.selectionStart, textarea.selectionEnd)
          .replace(/\[\[[a-z_-]+:[^\]\n|]*\|?([^\]\n]*)\]\]/g, '$1')
          .trim();
        var display = selected !== '' ? selected : item.title;
        insertAtCursor('[[' + item.reference + '|' + display.replace(/[\]\n]/g, '') + ']]');
        if (search) search.value = '';
        clearResults();
        closeSearch();
      });

      entry.appendChild(button);
      results.appendChild(entry);
    });

    results.hidden = false;
  }

  function runSearch() {
    if (!search) return;
    var term = search.value.trim();
    if (term.length < 2) {
      clearResults();
      return;
    }

    var kind = kindSelect ? kindSelect.value : 'all';
    fetch(
      '/admin/reference-search?q=' + encodeURIComponent(term) + '&kind=' + encodeURIComponent(kind),
      { credentials: 'same-origin', headers: { Accept: 'application/json' } },
    )
      .then(function (response) {
        if (!response.ok) throw new Error('Search failed (' + response.status + ').');
        return response.json();
      })
      .then(function (payload) {
        renderResults(payload.results || []);
      })
      .catch(function () {
        clearResults();
      });
  }

  if (search) {
    search.addEventListener('input', function () {
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(runSearch, 200);
    });

    search.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        clearResults();
        closeSearch();
        // Not also a way out of Focus view.
        event.preventDefault();
      }
      // Enter in the search box must not submit the form.
      if (event.key === 'Enter') event.preventDefault();
    });
  }

  if (kindSelect) kindSelect.addEventListener('change', runSearch);

  // --- Requests from the panel beside the text -----------------------------

  // Until the text has been clicked into there is no cursor the author chose,
  // and a browser may report the very start.
  var placed = false;
  textarea.addEventListener('focus', function () {
    placed = true;
  });

  /** Where a claim's code is, with the space before it, or null. */
  function claimAt(code) {
    var at = textarea.value.indexOf('[[my-claim:' + code + ']]');
    if (at === -1) return null;
    var from = at;
    while (/[ \t]/.test(textarea.value.charAt(from - 1))) from -= 1;
    return { from: from, at: at, to: at + code.length + 13 };
  }

  function select(from, to) {
    placed = true;
    textarea.focus();
    textarea.setSelectionRange(from, to);
  }

  textarea.addEventListener('editor:claim', function (event) {
    var claim = claimAt(event.detail.code);
    if (!claim) return;
    if (event.detail.remove) {
      // Everywhere this section makes it, since the panel shows it once.
      for (; claim; claim = claimAt(event.detail.code)) {
        // The space goes too, unless words follow straight after.
        var next = textarea.value.charAt(claim.to);
        select(next === '' || /[\s.,;:!?)\]]/.test(next) ? claim.from : claim.at, claim.to);
        insertAtCursor('');
      }
      return;
    }
    select(claim.from, claim.from);
    // Lets the writing page follow; the text has not changed.
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });

  textarea.addEventListener('editor:cite', function (event) {
    // Beside a claim, the footnote belongs with the sentence that makes it and
    // not wherever the cursor was left.
    var claim = event.detail.claim ? claimAt(event.detail.claim) : null;
    if (claim) select(claim.from, claim.from);
    cite(event.detail.slug, event.detail.pages);
  });

  textarea.addEventListener('editor:quote', function (event) {
    // After a selection, never over it, as with a citation.
    var at = placed ? textarea.selectionEnd : textarea.value.length;
    var before = textarea.value.slice(0, at);
    var after = textarea.value.slice(at);
    var text = event.detail.markdown;
    if (event.detail.block) {
      var above = before.trim() === '' ? 2 : /\n*$/.exec(before)[0].length;
      text = '\n'.repeat(Math.max(2 - above, 0)) + text;
      var below = /^\n*/.exec(after)[0].length;
      text += '\n'.repeat(Math.max(2 - below, 0));
    } else {
      if (/[^\s([\u2014\u2013]$/.test(before)) text = ' ' + text;
      if (/^[\p{L}\p{N}]/u.test(after)) text += ' ';
    }
    textarea.setSelectionRange(at, at);
    insertAtCursor(text);
  });

  textarea.addEventListener('editor:link', function (event) {
    var name = event.detail.text;
    // The same spans the server skipped when it found the name, blanked so
    // that a name already inside a reference is not matched.
    var prose = textarea.value.replace(
      /\[\[[^\]\n]*\]\]|```[\s\S]*?(?:```|$)|`[^`\n]*`|\]\([^)\n]*\)/g,
      function (match) {
        return ' '.repeat(match.length);
      },
    );
    var letter = /[\p{L}\p{N}]/u;
    // The server says which one it meant: "York" may also stand in "New York".
    // The text can have moved since, so it is the nearest one to that place.
    var at = -1;
    for (var next = prose.indexOf(name); next !== -1; next = prose.indexOf(name, next + 1)) {
      var isWhole =
        !letter.test(prose.charAt(next - 1)) && !letter.test(prose.charAt(next + name.length));
      if (
        isWhole &&
        (at === -1 || Math.abs(next - event.detail.at) < Math.abs(at - event.detail.at))
      ) {
        at = next;
      }
    }
    if (at === -1) return;
    textarea.setSelectionRange(at, at + name.length);
    insertAtCursor('[[' + event.detail.reference + '|' + name.replace(/[\]\n]/g, '') + ']]');
  });

  // The writing page's Cite and Link a name buttons: the same search, already
  // narrowed, and already looking for the words that are selected.
  document.querySelectorAll('[data-pick]').forEach(function (button) {
    button.addEventListener('click', function () {
      if (!search || !kindSelect) return;
      var citing = button.getAttribute('data-pick') === 'cite';
      kindSelect.value = citing ? 'cite' : 'all';
      if (!citing) {
        search.value = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd).trim();
      }
      var bar = document.getElementById('reference-bar');
      if (bar) bar.hidden = false;
      search.focus();
      runSearch();
    });
  });

  // --- Notes in the author's own words --------------------------------------

  var noteButton = document.getElementById('editor-note');
  if (noteButton) {
    noteButton.addEventListener('click', function () {
      // A selection becomes the note's text, for a sentence that turned out to
      // belong at the foot of the page.
      clearOfReferences();
      var selected = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd);
      // Inside the bracket, ready to type.
      insertAtCursor('^[' + selected + ']', 1);
    });
  }

  // --- Marks on unfinished places -------------------------------------------

  // Long enough that two marks in a dissertation never share a note.
  function newCode() {
    var letters = 'abcdefghijkmnpqrstuvwxyz23456789';
    return Array.from(window.crypto.getRandomValues(new Uint8Array(8)), function (value) {
      return letters.charAt(value % letters.length);
    }).join('');
  }

  /** Escape and a click elsewhere close a menu, as they would anywhere. */
  function closable(menu) {
    menu.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape' || !menu.open) return;
      menu.open = false;
      menu.querySelector('summary').focus();
      event.preventDefault();
    });
    document.addEventListener('click', function (event) {
      if (!menu.contains(event.target)) menu.open = false;
    });
  }

  var canCode = Boolean(window.crypto && window.crypto.getRandomValues);
  var markMenu = document.getElementById('mark-menu');
  if (markMenu && canCode) {
    markMenu.hidden = false;

    markMenu.addEventListener('click', function (event) {
      var button = event.target.closest('[data-mark]');
      if (!button) return;
      markMenu.open = false;
      // After the words it is about, whether they are selected or just typed.
      var at = placed ? textarea.selectionEnd : textarea.value.length;
      var before = textarea.value.charAt(at - 1);
      textarea.setSelectionRange(at, at);
      insertAtCursor(
        (before === '' || /\s/.test(before) ? '' : ' ') +
          '[[' +
          button.getAttribute('data-mark') +
          ':' +
          newCode() +
          ']]',
      );
    });
    closable(markMenu);
  }

  // --- Claims ----------------------------------------------------------------

  var claimMenu = document.getElementById('claim-menu');
  var claimSearch = document.getElementById('claim-search');
  var claimResults = document.getElementById('claim-results');
  if (claimMenu && claimSearch && claimResults && canCode) {
    claimMenu.hidden = false;
    closable(claimMenu);

    /** Puts a claim after the selected words, or after the sentence so far. */
    var placeClaim = function (code) {
      claimMenu.open = false;
      var at = placed ? textarea.selectionEnd : textarea.value.length;
      // Past the full stop and the footnotes the sentence already has.
      var rest = /^(?:[.,;:!?'"\u2019\u201d)]|\[\[cite:[^\]\n]*\]\])*/.exec(
        textarea.value.slice(at),
      );
      at += rest[0].length;
      var before = textarea.value.charAt(at - 1);
      textarea.setSelectionRange(at, at);
      insertAtCursor((before === '' || /\s/.test(before) ? '' : ' ') + '[[my-claim:' + code + ']]');
      textarea.dispatchEvent(new CustomEvent('claim:open', { detail: { code: code } }));
    };

    claimMenu.querySelector('[data-claim-new]').addEventListener('click', function () {
      var code = newCode();
      var end = placed ? textarea.selectionEnd : textarea.value.length;
      var start = placed ? textarea.selectionStart : end;
      var selected = textarea.value.slice(start, end);
      var stop = /^[.!?]?/.exec(textarea.value.slice(end))[0];
      var body = new URLSearchParams();
      body.set('_csrf', csrf);
      body.set('selected', selected.trim() === '' ? '' : selected + stop);
      body.set('before', textarea.value.slice(0, end) + stop);
      claimMenu.open = false;
      var finish = function () {
        placeClaim(code);
      };
      // Placed either way: a claim the server has not heard of is recorded
      // from the text when the chapter is saved.
      fetch('/admin/claims/' + code + '/start', {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-CSRF-Token': csrf,
          Accept: 'application/json',
        },
        body: body.toString(),
      }).then(finish, finish);
    });

    var claimTimer = null;
    var claimRequest = 0;
    var searchClaims = function () {
      claimRequest += 1;
      var mine = claimRequest;
      fetch('/admin/claim-search?q=' + encodeURIComponent(claimSearch.value), {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      })
        .then(function (response) {
          if (!response.ok) throw new Error('refused');
          return response.json();
        })
        .then(function (found) {
          if (mine !== claimRequest) return;
          claimResults.textContent = '';
          // Until there is a claim there is nothing to search.
          claimMenu.querySelector('[data-claim-again]').hidden =
            found.total === 0 && claimSearch.value === '';
          found.claims.forEach(function (claim) {
            var entry = document.createElement('li');
            var button = document.createElement('button');
            button.type = 'button';
            button.textContent = claim.wording;
            var where = document.createElement('span');
            where.className = 'muted';
            where.textContent = claim.where;
            button.appendChild(where);
            button.addEventListener('click', function () {
              placeClaim(claim.code);
            });
            entry.appendChild(button);
            claimResults.appendChild(entry);
          });
          if (found.claims.length < found.total || found.total === 0) {
            var more = document.createElement('li');
            more.className = 'muted small';
            more.textContent =
              found.total === 0
                ? 'No claim says that.'
                : found.total - found.claims.length + ' more. Type to narrow it down.';
            claimResults.appendChild(more);
          }
        })
        .catch(function () {
          claimMenu.querySelector('[data-claim-again]').hidden = false;
          claimResults.textContent = 'Your claims could not be searched. Try again.';
        });
    };
    claimMenu.addEventListener('toggle', function () {
      if (!claimMenu.open) return;
      claimSearch.value = '';
      searchClaims();
    });
    claimSearch.addEventListener('input', function () {
      window.clearTimeout(claimTimer);
      claimTimer = window.setTimeout(searchClaims, 200);
    });
    claimSearch.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') event.preventDefault();
    });
  }

  // --- Preview -------------------------------------------------------------

  if (previewButton && previewPane && previewBody) {
    previewButton.addEventListener('click', function () {
      if (!previewPane.hidden) {
        previewPane.hidden = true;
        previewButton.textContent = 'Preview';
        return;
      }

      previewButton.disabled = true;
      var body = new URLSearchParams();
      body.set('_csrf', csrf);
      body.set('bodyMarkdown', textarea.value);

      fetch(previewUrl, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-CSRF-Token': csrf,
        },
        body: body.toString(),
      })
        .then(function (response) {
          if (!response.ok) throw new Error('Preview failed (' + response.status + ').');
          return response.json();
        })
        .then(function (payload) {
          // The fragment was produced by the server's own renderer with raw
          // HTML disabled, so it contains only tags that renderer emits.
          previewBody.innerHTML = payload.html;

          if (previewFootnotes) {
            previewFootnotes.textContent = '';
            (payload.footnotes || []).forEach(function (note) {
              var item = document.createElement('li');
              item.id = 'fn-' + note.number;
              item.innerHTML = note.html;
              previewFootnotes.appendChild(item);
            });
          }

          previewPane.hidden = false;
          previewButton.textContent = 'Hide preview';
        })
        .catch(function (error) {
          previewBody.textContent = error.message;
          previewPane.hidden = false;
        })
        .finally(function () {
          previewButton.disabled = false;
        });
    });
  }
})();

/**
 * Slug type-ahead.
 *
 * A relationship and an event's place are both recorded by typing the other
 * item's slug, which means remembering it. This fills a native <datalist> from
 * the same admin search the reference picker uses, so the field keeps working
 * exactly as before with JavaScript off -- it just stops requiring recall.
 *
 * The list is scoped by `data-slug-picker`, or by another control named in
 * `data-slug-picker-kind-from` when the kind is itself a choice on the form.
 */
(function () {
  'use strict';

  var ready = new WeakSet();

  // Fields come and go with the panel beside the text, so each is set up when
  // it is first used.
  document.addEventListener('focusin', function (event) {
    var input = event.target;
    if (!input.matches('input[data-slug-picker]') || ready.has(input)) return;
    ready.add(input);
    var datalist = document.getElementById(input.getAttribute('list') || '');
    if (!datalist) return;

    var fixedKind = input.getAttribute('data-slug-picker') || 'all';
    var kindSource = document.getElementById(
      input.getAttribute('data-slug-picker-kind-from') || '',
    );
    var timer = null;
    var lastQuery = '';

    function fill() {
      var term = input.value.trim();
      var kind = kindSource ? kindSource.value : fixedKind;
      var query = kind + '\u0000' + term;

      // Typing a slug that was just picked would otherwise re-query on every
      // keystroke that changes nothing.
      if (term.length < 2 || query === lastQuery) return;
      lastQuery = query;

      fetch(
        '/admin/reference-search?q=' +
          encodeURIComponent(term) +
          '&kind=' +
          encodeURIComponent(kind),
        { credentials: 'same-origin', headers: { Accept: 'application/json' } },
      )
        .then(function (response) {
          if (!response.ok) throw new Error('Search failed (' + response.status + ').');
          return response.json();
        })
        .then(function (payload) {
          datalist.textContent = '';
          (payload.results || []).forEach(function (item) {
            var option = document.createElement('option');
            // The value is the slug, because that is what the field stores.
            option.value = item.slug;
            // textContent, not markup: titles are author-supplied data.
            var label =
              item.title +
              (item.byline ? ' · ' + item.byline : '') +
              (item.visibility === 'public' ? '' : ' · private');
            // The browser hides a suggestion that does not hold what was typed,
            // and a first name, a DOI or words in another order may be in none
            // of it. The server has already matched, so the reason is said.
            var shown = (label + '\u0000' + item.slug).toLowerCase();
            if (shown.indexOf(term.toLowerCase()) === -1) label += ' · matches ' + term;
            option.label = label;
            datalist.appendChild(option);
          });
        })
        .catch(function () {
          // A failed lookup leaves the field exactly as usable as it was
          // before this script ran.
          datalist.textContent = '';
        });
    }

    input.addEventListener('input', function () {
      window.clearTimeout(timer);
      timer = window.setTimeout(fill, 200);
    });

    if (kindSource) {
      kindSource.addEventListener('change', function () {
        lastQuery = '';
        fill();
      });
    }
  });
})();
