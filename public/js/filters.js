/*
 * Folds a filter panel on a phone.
 *
 * The panel is a <details> rendered open, so without this script every filter
 * is on the page and nothing is lost. On a narrow screen, and only when no
 * filter is in use, it is closed so that what the filters act on is on the
 * first screen. Widening the window opens it again, because above the
 * breakpoint its summary is hidden and could not be used to open it.
 */
(function () {
  'use strict';

  var narrow = window.matchMedia('(max-width: 40rem)');
  var panels = document.querySelectorAll('details.filter-panel');

  function apply() {
    panels.forEach(function (panel) {
      if (!narrow.matches) {
        panel.open = true;
      } else if (!panel.hasAttribute('data-filtered')) {
        panel.open = false;
      }
    });
  }

  apply();
  narrow.addEventListener('change', apply);
})();
