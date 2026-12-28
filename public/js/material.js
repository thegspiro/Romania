/**
 * Keeps the panel beside the text in step with the text.
 *
 * The server works out what belongs in the panel and renders it; this sends
 * the text as it stands, puts the answer on the page, and remembers which
 * lists are folded. Without it the panel is still there, as it was when the
 * page loaded.
 */
(function () {
  'use strict';

  var panel = document.getElementById('section-material');
  var textarea = document.getElementById('bodyMarkdown');
  if (!panel || !textarea) return;

  var status = document.getElementById('material-status');
  var csrf = panel.getAttribute('data-csrf') || '';
  var PAUSE = 900;
  var FOLDED = 'writing-panel-folded';

  var timer = null;
  var lastSent = '';
  var request = 0;
  // "Show all" and the like stay open while the panel refreshes, but a new
  // visit starts short again.
  var expanded = {};

  function say(text) {
    if (status) status.textContent = text;
  }

  // --- Folding ---------------------------------------------------------------

  function readFolded() {
    try {
      return JSON.parse(window.localStorage.getItem(FOLDED) || '{}') || {};
    } catch {
      return {};
    }
  }

  /** Open unless folded, except a list that asks to start as one line. */
  function isOpen(list, folded) {
    var choice = folded[list.getAttribute('data-list')];
    return choice === undefined ? !list.hasAttribute('data-starts-folded') : choice === false;
  }

  function restore() {
    var folded = readFolded();
    panel.querySelectorAll('[data-list]').forEach(function (list) {
      list.open = isOpen(list, folded);
    });
    panel.querySelectorAll('[data-more]').forEach(function (more) {
      more.open = expanded[more.getAttribute('data-more')] === true;
    });
    panel.querySelectorAll('[data-needs-script]').forEach(function (button) {
      button.hidden = false;
    });
  }

  // `toggle` does not bubble, so it is caught on the way down.
  panel.addEventListener(
    'toggle',
    function (event) {
      var more = event.target.getAttribute('data-more');
      if (more) {
        expanded[more] = event.target.open;
        return;
      }
      var list = event.target.getAttribute('data-list');
      if (!list) return;
      var folded = readFolded();
      folded[list] = !event.target.open;
      try {
        window.localStorage.setItem(FOLDED, JSON.stringify(folded));
      } catch {
        // Storage can be full or switched off; the list still folds.
      }
    },
    true,
  );

  // --- Following the text ----------------------------------------------------

  function currentParagraph() {
    var value = textarea.value;
    var caret = textarea.selectionStart;
    var start = value.lastIndexOf('\n\n', Math.max(caret - 1, 0));
    var end = value.indexOf('\n\n', caret);
    return value.slice(start === -1 ? 0 : start, end === -1 ? value.length : end);
  }

  function post(url, fields, accept) {
    fields.set('_csrf', csrf);
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-CSRF-Token': csrf,
        Accept: accept,
      },
      body: fields.toString(),
    }).then(function (response) {
      if (!response.ok) throw Object.assign(new Error('refused'), { status: response.status });
      return response;
    });
  }

  /** A form in the panel with something typed in it that has not been sent. */
  function isTyped(form) {
    return Array.from(form.elements).some(function (field) {
      if (field.matches('input[type="text"], textarea')) return field.value !== field.defaultValue;
      return false;
    });
  }

  /** Whether somebody is in the middle of one of the panel's own forms. */
  function isBusy() {
    var form = document.activeElement && document.activeElement.closest('form[data-keep]');
    return Boolean(form && panel.contains(form));
  }

  function refresh(force) {
    window.clearTimeout(timer);
    // Somebody is typing a page number in the panel. Replacing it would take
    // the field away; closing the field asks for a refresh.
    if (panel.querySelector('.cite-pages') || (!force && isBusy())) return Promise.resolve();

    var paragraph = currentParagraph();
    var key = paragraph + '\u0000' + textarea.value;
    if (!force && key === lastSent) return Promise.resolve();
    lastSent = key;

    var fields = new URLSearchParams();
    fields.set('bodyMarkdown', textarea.value);
    fields.set('paragraph', paragraph);
    request += 1;
    var mine = request;

    return post(panel.getAttribute('data-url'), fields, 'text/html')
      .then(function (response) {
        return response.text();
      })
      .then(function (html) {
        // A slower, older answer must not replace a newer one.
        if (mine !== request || panel.querySelector('.cite-pages') || (!force && isBusy())) {
          lastSent = '';
          return;
        }
        var typed = Array.from(panel.querySelectorAll('form[data-keep]')).filter(isTyped);
        // Rendered by this site's own template with escaping on.
        panel.innerHTML = html;
        // A half-written note outlives the list around it.
        typed.forEach(function (form) {
          var fresh = panel.querySelector('[data-keep="' + form.getAttribute('data-keep') + '"]');
          if (fresh) fresh.replaceWith(form);
        });
        restore();
        if (wantedClaim) openClaim(wantedClaim);
        say('');
      })
      .catch(function () {
        lastSent = '';
        say('This list could not be updated. It will try again as you write.');
      });
  }

  // The claim to show once the list that holds it has arrived.
  var wantedClaim = '';

  /** Moves the keyboard there only for a claim that was clicked. */
  function openClaim(code, focus) {
    var entry = panel.querySelector('[data-claim="' + code + '"]');
    if (!entry) return false;
    wantedClaim = '';
    entry.closest('[data-list]').open = true;
    entry.scrollIntoView({ block: 'nearest' });
    if (focus) entry.focus({ preventScroll: true });
    return true;
  }

  textarea.addEventListener('claim:open', function (event) {
    if (openClaim(event.detail.code, event.detail.focus)) return;
    wantedClaim = event.detail.code;
    refresh(true);
  });

  // Leaving a form lets the lists catch up with what was written meanwhile.
  panel.addEventListener('focusout', schedule);

  function schedule() {
    window.clearTimeout(timer);
    timer = window.setTimeout(refresh, PAUSE);
  }

  ['input', 'keyup', 'click', 'editor:moved'].forEach(function (name) {
    textarea.addEventListener(name, schedule);
  });

  // --- Actions ---------------------------------------------------------------

  function tell(name, detail) {
    textarea.dispatchEvent(new CustomEvent(name, { detail: detail }));
  }

  function askForPages(button) {
    var open = panel.querySelector('.cite-pages');
    if (open) open.remove();

    var row = document.createElement('div');
    row.className = 'cite-pages';
    var label = document.createElement('label');
    label.textContent = 'Page';
    var input = document.createElement('input');
    input.type = 'text';
    input.placeholder = '45 or 45-47';
    input.maxLength = 190;
    input.value = button.getAttribute('data-pages') || '';
    label.appendChild(input);
    var add = document.createElement('button');
    add.type = 'button';
    add.textContent = 'Add footnote';
    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'link-button';
    cancel.textContent = 'Cancel';
    row.appendChild(label);
    row.appendChild(add);
    row.appendChild(cancel);

    function close() {
      row.remove();
      schedule();
    }
    function cite() {
      row.remove();
      tell('editor:cite', {
        slug: button.getAttribute('data-cite'),
        pages: input.value,
        claim: button.getAttribute('data-cite-at'),
      });
    }
    add.addEventListener('click', cite);
    cancel.addEventListener('click', function () {
      close();
      button.focus();
    });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        cite();
      }
      if (event.key === 'Escape') {
        close();
        button.focus();
      }
    });

    button.closest('li').appendChild(row);
    input.focus();
  }

  panel.addEventListener('click', function (event) {
    var button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-cite')) askForPages(button);
    if (button.hasAttribute('data-go-to-claim')) {
      tell('editor:claim', { code: button.getAttribute('data-go-to-claim') });
    }
    if (button.hasAttribute('data-drop-claim')) {
      tell('editor:claim', { code: button.getAttribute('data-drop-claim'), remove: true });
    }
    if (button.hasAttribute('data-link-reference')) {
      tell('editor:link', {
        text: button.getAttribute('data-link-text'),
        at: Number(button.getAttribute('data-link-at')),
        reference: button.getAttribute('data-link-reference'),
      });
    }
  });

  document.addEventListener('submit', function (event) {
    var form = event.target;
    if (!form.hasAttribute('data-material-action')) return;
    event.preventDefault();

    var list = form.closest('[data-list]');
    var name = list ? list.getAttribute('data-list') : null;
    post(form.getAttribute('action'), new URLSearchParams(new FormData(form)), 'application/json')
      .then(function () {
        // Sent, so there is nothing left in it to keep.
        if (panel.contains(form)) {
          form.removeAttribute('data-keep');
          var more = form.closest('[data-more^="claim-"]');
          if (more) expanded[more.getAttribute('data-more')] = false;
        } else {
          form.reset();
        }
        return refresh(true);
      })
      .then(function () {
        // The button pressed is gone; without this the keyboard would be sent
        // back to the top of the page.
        var summary = name && panel.querySelector('[data-list="' + name + '"] > summary');
        if (summary) summary.focus();
      })
      .catch(function (error) {
        if (error.status === 409) {
          say('That source is already on this claim. Open the claim to change what it says.');
          return;
        }
        say('That could not be saved. Choose an item from the list and try again.');
      });
  });

  restore();
})();
