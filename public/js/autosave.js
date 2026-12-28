/**
 * Autosave for the essay editor.
 *
 * Sends the title and body to the server a moment after typing pauses, and at
 * least every few seconds while it does not. The server keeps them as a private
 * working copy; the saved essay changes only when the form is submitted.
 *
 * Progressive enhancement: without this script the form saves as it always
 * has, and the hidden fields it posts still stop one window from overwriting
 * another.
 */
(function () {
  'use strict';

  var form = document.querySelector('form[data-autosave]');
  if (!form) return;

  var url = form.getAttribute('data-autosave');
  var status = document.getElementById('autosave-status');
  var title = form.elements.namedItem('title');
  var body = form.elements.namedItem('bodyMarkdown');
  var base = form.elements.namedItem('baseRevision');
  var version = form.elements.namedItem('draftVersion');
  var csrf = form.elements.namedItem('_csrf');
  if (!title || !body || !base || !version || !csrf) return;

  var PAUSE = 1500;
  var LONGEST = 5000;
  var RETRY = 10000;
  // A browser refuses a keepalive request larger than this.
  var KEEPALIVE_LIMIT = 60000;

  var pauseTimer = null;
  var longestTimer = null;
  var inFlight = false;
  var dirty = false;
  var stopped = false;

  function say(text, isProblem) {
    if (!status) return;
    status.textContent = text;
    status.classList.toggle('autosave-problem', isProblem === true);
  }

  function clock(iso) {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function clearTimers() {
    window.clearTimeout(pauseTimer);
    window.clearTimeout(longestTimer);
    pauseTimer = null;
    longestTimer = null;
  }

  function schedule() {
    if (stopped) return;
    window.clearTimeout(pauseTimer);
    pauseTimer = window.setTimeout(send, PAUSE);
    if (longestTimer === null) longestTimer = window.setTimeout(send, LONGEST);
  }

  function send(leaving) {
    if (stopped || inFlight || !dirty) return;
    clearTimers();
    inFlight = true;
    dirty = false;

    var fields = new URLSearchParams();
    fields.set('_csrf', csrf.value);
    fields.set('title', title.value);
    fields.set('bodyMarkdown', body.value);
    fields.set('baseRevision', base.value);
    fields.set('draftVersion', version.value);
    var payload = fields.toString();

    if (leaving !== true) say('Saving…');

    fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      // A signed-out session answers with a redirect to the sign-in page, which
      // must not be mistaken for a save.
      redirect: 'error',
      keepalive: leaving === true && payload.length < KEEPALIVE_LIMIT,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-CSRF-Token': csrf.value,
        Accept: 'application/json',
      },
      body: payload,
    })
      .then(function (response) {
        if (response.status === 409) {
          stopped = true;
          say(
            'Not saving: this essay is open in another window. Save version to compare the two.',
            true,
          );
          return null;
        }
        if (!response.ok) throw new Error('autosave failed');
        return response.json();
      })
      .then(function (result) {
        inFlight = false;
        if (result === null) return;
        version.value = String(result.version);
        if (result.outdated) {
          say(
            'Working copy saved at ' +
              clock(result.savedAt) +
              '. The essay was also saved elsewhere; Save version to compare.',
            true,
          );
        } else {
          say('Working copy saved at ' + clock(result.savedAt));
        }
        if (dirty) schedule();
      })
      .catch(function () {
        inFlight = false;
        if (stopped) return;
        dirty = true;
        say('Not saved. Trying again. Keep this page open.', true);
        pauseTimer = window.setTimeout(send, RETRY);
      });
  }

  function changed() {
    dirty = true;
    schedule();
  }

  title.addEventListener('input', changed);
  body.addEventListener('input', changed);

  // Leaving the tab is the moment a pending pause would otherwise be lost.
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') send(true);
  });

  // The browser's own warning, and only while something really is unsaved.
  window.addEventListener('beforeunload', function (event) {
    if (dirty || inFlight) event.preventDefault();
  });

  form.addEventListener('submit', function () {
    stopped = true;
    dirty = false;
    inFlight = false;
    clearTimers();
  });

  say(version.value === '0' ? 'All changes saved' : 'Working copy restored');
})();
