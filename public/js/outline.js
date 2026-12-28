/**
 * Dragging pieces in an outline.
 *
 * It shows where a piece would land and then posts the same form the arrows
 * do. The server decides what the place allows; the limits here only keep the
 * line that is shown honest. Without this script the arrows do everything.
 */
(function () {
  'use strict';

  var outline = document.getElementById('outline');
  if (!outline) return;

  document.querySelectorAll('[data-needs-script]').forEach(function (element) {
    element.hidden = false;
  });

  var LEVEL = 24;
  var DEEPEST = 5;
  var dragged = null;
  var place = null;
  var line = document.createElement('li');
  line.setAttribute('aria-hidden', 'true');

  function depthOf(piece) {
    return Number(piece.getAttribute('data-depth'));
  }

  function pieces() {
    return Array.from(outline.querySelectorAll('.outline-piece'));
  }

  /** The piece and every deeper one straight after it. */
  function branch(piece) {
    var all = pieces();
    var start = all.indexOf(piece);
    var end = start + 1;
    while (end < all.length && depthOf(all[end]) > depthOf(piece)) end += 1;
    return all.slice(start, end);
  }

  document.addEventListener('dragstart', function (event) {
    var handle = event.target.closest && event.target.closest('.outline-handle');
    if (!handle) return;
    var row = handle.closest('li');
    var moving = row.hasAttribute('data-item') ? [] : branch(row);
    dragged = { row: row, moving: moving };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', '');
    event.dataTransfer.setDragImage(row, 12, 12);
    (moving.length > 0 ? moving : [row]).forEach(function (piece) {
      piece.classList.add('is-moving');
    });
  });

  outline.addEventListener('dragover', function (event) {
    if (!dragged) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';

    var others = pieces().filter(function (piece) {
      return dragged.moving.indexOf(piece) === -1;
    });
    var at = others.findIndex(function (piece) {
      var box = piece.getBoundingClientRect();
      return event.clientY < box.top + box.height / 2;
    });
    if (at === -1) at = others.length;

    var highest = at === 0 ? 0 : Math.min(depthOf(others[at - 1]) + 1, DEEPEST);
    var lowest = Math.min(at < others.length ? depthOf(others[at]) : 0, highest);
    var wanted = Math.round((event.clientX - outline.getBoundingClientRect().left - 12) / LEVEL);
    var depth = Math.min(Math.max(wanted, lowest), highest);

    place = { before: at < others.length ? others[at].getAttribute('data-id') : '0', depth: depth };
    line.className = 'outline-drop outline-depth-' + depth;
    var next = others[at] || null;
    if (line.nextSibling !== next || line.parentNode !== outline) outline.insertBefore(line, next);
  });

  outline.addEventListener('dragleave', function (event) {
    if (outline.contains(event.relatedTarget)) return;
    line.remove();
    place = null;
  });

  outline.addEventListener('drop', function (event) {
    if (!dragged || !place) return;
    event.preventDefault();
    var fields = { _csrf: outline.getAttribute('data-csrf'), before: place.before };
    fields.depth = String(place.depth);
    // Built from numbers, so nothing else on the page can become the address.
    var action =
      '/admin/manuscripts/' + Number(outline.getAttribute('data-manuscript')) + '/sections';
    var item = dragged.row.getAttribute('data-item');
    if (item) fields.itemId = item;
    else action += '/' + Number(dragged.row.getAttribute('data-id')) + '/move';

    var form = document.createElement('form');
    form.method = 'post';
    form.action = action;
    Object.keys(fields).forEach(function (name) {
      var input = document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = fields[name];
      form.appendChild(input);
    });
    document.body.appendChild(form);
    form.submit();
  });

  document.addEventListener('dragend', function () {
    document.querySelectorAll('.is-moving').forEach(function (piece) {
      piece.classList.remove('is-moving');
    });
    line.remove();
    dragged = null;
    place = null;
  });
})();
