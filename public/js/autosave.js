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
  var discardVersion = document.querySelector('form[data-discard-draft] [name="draftVersion"]');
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
  // Set while a submit waits for the autosave already on its way.
  var waiting = null;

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

    var request = fetch(url, {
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
        if (discardVersion) discardVersion.value = version.value;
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
        if (dirty && waiting === null) schedule();
      })
      .catch(function () {
        inFlight = false;
        if (stopped) return;
        dirty = true;
        say('Not saved. Trying again. Keep this page open.', true);
        if (waiting === null) pauseTimer = window.setTimeout(send, RETRY);
      });
    request.then(function () {
      if (waiting !== null) waiting();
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

  form.addEventListener('submit', function (event) {
    // An autosave still on its way would arrive as another window's: before
    // this save it would be taken for unseen typing, after it for a new copy.
    // So the save waits for it, though never for long.
    if (inFlight) {
      event.preventDefault();
      if (waiting !== null) return;
      var button = event.submitter;
      var limit = window.setTimeout(function () {
        waiting();
      }, LONGEST);
      waiting = function () {
        window.clearTimeout(limit);
        waiting = null;
        inFlight = false;
        form.requestSubmit(button);
      };
      clearTimers();
      say('Saving…');
      return;
    }
    stopped = true;
    dirty = false;
    inFlight = false;
    clearTimers();
  });

  say(version.value === '0' ? 'All changes saved' : 'Working copy restored');
})();
