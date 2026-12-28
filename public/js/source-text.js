/**
 * Finding a passage in the sources beside the text, and quoting it.
 *
 * The server searches and renders; this keeps the answer in the panel, works
 * out which words are selected and on which printed pages, and hands them to
 * the editor. What a quotation looks like in the text is decided once, in
 * src/content/quotation.ts.
 */
(function () {
  'use strict';

  var finder = document.getElementById('text-finder');
  var textarea = document.getElementById('bodyMarkdown');
  var kit = window.WritingKit;
  if (!finder || !textarea || !kit) return;

  var input = document.getElementById('text-query');
  var results = document.getElementById('text-results');
  var reader = document.getElementById('text-reader');
  var pages = document.getElementById('text-pages');
  var quote = document.getElementById('text-quote');
  var status = document.getElementById('text-status');
  finder.hidden = false;

  var timer = null;
  var request = 0;

  function load(url) {
    return fetch(url, { credentials: 'same-origin', headers: { Accept: 'text/html' } }).then(
      function (response) {
        if (!response.ok) throw new Error('refused');
        return response.text();
      },
    );
  }

  function search() {
    request += 1;
    var mine = request;
    if (input.value.trim().length < 2) {
      results.textContent = '';
      return;
    }
    load('/admin/text-search?q=' + encodeURIComponent(input.value))
      .then(function (html) {
        if (mine !== request) return;
        // Rendered by this site's own template with escaping on.
        results.innerHTML = html;
        results.hidden = false;
        reader.hidden = true;
        status.textContent = '';
      })
      .catch(function () {
        status.textContent = 'The texts could not be searched. Try again.';
      });
  }

  input.addEventListener('input', function () {
    window.clearTimeout(timer);
    timer = window.setTimeout(search, 300);
  });
  input.addEventListener('keydown', function (event) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    window.clearTimeout(timer);
    search();
  });

  /** `more` puts the page under those already open. */
  function read(sourceId, page, more) {
    load('/admin/text-page?source=' + sourceId + '&page=' + page)
      .then(function (html) {
        if (more) {
          more.remove();
          pages.insertAdjacentHTML('beforeend', html);
        } else {
          pages.innerHTML = html;
          finder.open = true;
          reader.hidden = false;
          results.hidden = true;
          document.getElementById('text-back').hidden = results.childElementCount === 0;
          reader.scrollIntoView({ block: 'nearest' });
        }
        status.textContent = '';
        offer();
      })
      .catch(function () {
        status.textContent = 'That page could not be opened. Try again.';
      });
  }

  document.addEventListener('click', function (event) {
    var button = event.target.closest('[data-read], [data-read-on]');
    if (!button) return;
    var page = button.getAttribute('data-page') || '0';
    if (button.hasAttribute('data-read')) read(button.getAttribute('data-read'), page);
    else read(button.getAttribute('data-read-on'), page, button);
  });

  document.getElementById('text-back').addEventListener('click', function () {
    reader.hidden = true;
    results.hidden = false;
    status.textContent = '';
  });

  // --- Quoting ---------------------------------------------------------------

  /** What is selected in the open pages, or null. */
  function selected() {
    var selection = document.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
    var range = selection.getRangeAt(0);
    var first = null;
    var last = null;
    var text = '';

    pages.querySelectorAll('.text-passage p').forEach(function (paragraph) {
      if (!range.intersectsNode(paragraph)) return;
      var part = document.createRange();
      part.selectNodeContents(paragraph);
      if (paragraph.contains(range.startContainer)) {
        part.setStart(range.startContainer, range.startOffset);
      }
      if (paragraph.contains(range.endContainer)) {
        part.setEnd(range.endContainer, range.endOffset);
      }
      var words = part.toString().trim();
      if (words === '') return;
      var page = paragraph.closest('[data-page-label]');
      // A paragraph that runs over the page is one paragraph.
      var runsOn = last !== null && last !== page && !/[.!?:][”"’')]*$/.test(text);
      text += (text === '' ? '' : runsOn ? ' ' : '\n\n') + words;
      if (first === null) first = page;
      last = page;
    });
    if (first === null) return null;
    return {
      text: text,
      slug: first.getAttribute('data-slug'),
      first: first.getAttribute('data-page-label'),
      last: last.getAttribute('data-page-label'),
    };
  }

  function offer() {
    quote.disabled = selected() === null;
  }
  document.addEventListener('selectionchange', offer);

  // Pressing the button must not take the selection away.
  quote.addEventListener('mousedown', function (event) {
    event.preventDefault();
  });
  quote.addEventListener('click', function () {
    var passage = selected();
    if (!passage) return;
    var numbers = kit.pageRange(passage.first, passage.last);
    textarea.dispatchEvent(
      new CustomEvent('editor:quote', {
        detail: kit.quotation(passage.text, passage.slug, numbers),
      }),
    );
    status.textContent =
      numbers === ''
        ? 'Quoted. No page number is printed there, so the footnote has none.'
        : (numbers.includes('-') ? 'Quoted, with pages ' : 'Quoted, with page ') +
          numbers +
          ' in the footnote.';
  });
})();
