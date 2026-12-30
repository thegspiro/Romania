/**
 * The source form: fields that fit the type, boxes for names, and the footnote
 * as it will print.
 *
 * Progressive enhancement. Without it the form has every field, names are typed
 * one to a line, and the footnote is shown after saving. What is saved is the
 * same either way: the boxes for names only write into the text field that is
 * submitted, and hiding a field does not take it out of the form.
 *
 * Which fields a type shows comes with each type, from
 * src/citations/source-fields.ts. A field that holds something is never hidden:
 * most of them print in a footnote, whatever the type.
 */
(function () {
  'use strict';

  var type = document.getElementById('cslType');
  var scope = document.querySelector('.field-scope');
  if (!type || !scope) return;
  var form = type.form;

  function element(tag, className, text) {
    var made = document.createElement(tag);
    if (className) made.className = className;
    if (text) made.textContent = text;
    return made;
  }

  function isGovernment() {
    return type.options[type.selectedIndex].hasAttribute('data-government');
  }

  // --- Names ---------------------------------------------------------------

  /** What `parseCreators` in src/citations/csl.ts makes of a line. */
  function readName(line) {
    var comma = line.indexOf(',');
    if (comma === -1) return { kind: 'organization', name: line };
    var family = line.slice(0, comma).trim();
    var given = line.slice(comma + 1).trim();
    if (family === '') return { kind: 'organization', name: given || line };
    return { kind: 'person', family: family, given: given };
  }

  /** The line that reads back as this name. '' for a row with nothing in it. */
  function writeName(name) {
    if (name.kind === 'organization') {
      var whole = name.name.trim();
      return whole.indexOf(',') === -1 ? whole : ', ' + whole;
    }
    // A comma belongs between the two, so one typed inside a last name goes.
    var family = name.family.replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
    var given = name.given.trim();
    if (family === '') return given.indexOf(',') === -1 ? given : ', ' + given;
    return (family + ', ' + given).trim();
  }

  /** Puts rows of boxes over one of the fields that hold names. */
  function namesOver(field) {
    var id = field.getAttribute('data-names');
    var source = document.getElementById(id);
    var label = field.querySelector('label');
    var hint = field.querySelector('.hint');
    var rows = [];
    var made = 0;

    var group = element('div', 'name-rows');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-labelledby', label.id);
    var list = element('div');
    var add = element('button', 'link-button', 'Add a name');
    add.type = 'button';
    group.appendChild(list);
    group.appendChild(add);

    function save() {
      source.value = rows
        .map(function (row) {
          return row.line;
        })
        .filter(Boolean)
        .join('\n');
      source.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function draw() {
      list.textContent = '';
      rows.forEach(function (row, index) {
        row.up.hidden = index === 0;
        row.remove.hidden = rows.length === 1 && row.line === '';
        list.appendChild(row.element);
      });
      add.textContent = rows.length === 0 ? 'Add a name' : 'Add another name';
    }

    function box(text, value, className) {
      made += 1;
      var wrap = element('span', 'name-part ' + className);
      var caption = element('label', '', text);
      var input = element('input');
      input.type = 'text';
      input.id = id + '-name-' + made;
      input.value = value;
      input.autocomplete = 'off';
      caption.setAttribute('for', input.id);
      wrap.appendChild(caption);
      wrap.appendChild(input);
      return { element: wrap, input: input };
    }

    function addRow(name, line) {
      // `line` stays as it was stored until the row is changed: a stored name
      // can hold more than the boxes show, and is matched by its line.
      var row = { element: element('div', 'name-row'), line: line };
      var parts = element('div', 'name-parts');
      var kind = element('select');
      kind.setAttribute('aria-label', 'Person or organization');
      [
        ['person', 'Person'],
        ['organization', 'Organization'],
      ].forEach(function (entry) {
        var option = element('option', '', entry[1]);
        option.value = entry[0];
        kind.appendChild(option);
      });
      kind.value = name.kind;

      var given;
      var family;
      var whole;

      function current() {
        return kind.value === 'person'
          ? { kind: 'person', given: given.input.value, family: family.input.value }
          : { kind: 'organization', name: whole.input.value };
      }
      function changed() {
        row.line = writeName(current());
        row.remove.hidden = rows.length === 1 && row.line === '';
        save();
      }
      function fill(value) {
        parts.textContent = '';
        if (value.kind === 'person') {
          given = box('First name', value.given, '');
          family = box('Last name', value.family, '');
          parts.appendChild(given.element);
          parts.appendChild(family.element);
        } else {
          whole = box('Name of the organization', value.name, 'name-whole');
          // Names already used, so that one body is spelled one way.
          whole.input.setAttribute('list', 'organizations-used');
          parts.appendChild(whole.element);
        }
      }
      parts.addEventListener('input', function (event) {
        // The boxes have no names of their own; only the field's text is news.
        event.stopPropagation();
        changed();
      });
      kind.addEventListener('change', function () {
        if (kind.value === 'person') {
          // The last word is a first guess, in a box where it can be seen.
          var words = whole.input.value.replace(/,/g, ' ').trim().split(/\s+/);
          var last = words.pop() || '';
          fill({ kind: 'person', given: words.join(' '), family: last });
        } else {
          var together = given.input.value.trim() + ' ' + family.input.value.trim();
          fill({ kind: 'organization', name: together.trim() });
        }
        changed();
      });

      row.up = element('button', 'link-button', 'Move up');
      row.up.type = 'button';
      row.up.addEventListener('click', function () {
        var at = rows.indexOf(row);
        rows.splice(at, 1);
        rows.splice(at - 1, 0, row);
        draw();
        save();
        (row.up.hidden ? kind : row.up).focus();
      });
      row.remove = element('button', 'link-button', 'Remove');
      row.remove.type = 'button';
      row.remove.addEventListener('click', function () {
        rows.splice(rows.indexOf(row), 1);
        draw();
        save();
        add.focus();
      });

      fill(name);
      var actions = element('div', 'name-actions');
      actions.appendChild(row.up);
      actions.appendChild(row.remove);
      row.element.appendChild(kind);
      row.element.appendChild(parts);
      row.element.appendChild(actions);
      row.setKind = function (value) {
        if (row.line !== '' || kind.value === value) return;
        kind.value = value;
        fill(
          value === 'person' ? { kind: value, given: '', family: '' } : { kind: value, name: '' },
        );
      };
      row.focus = function () {
        parts.querySelector('input').focus();
      };
      rows.push(row);
      return row;
    }

    function addEmpty() {
      return addRow(
        isGovernment() && id === 'authors'
          ? { kind: 'organization', name: '' }
          : { kind: 'person', given: '', family: '' },
        '',
      );
    }

    source.value
      .split(/\r?\n/)
      .map(function (line) {
        return line.trim();
      })
      .filter(Boolean)
      .forEach(function (line) {
        addRow(readName(line), line);
      });
    // Most sources have an author, and few an editor or a translator.
    if (rows.length === 0 && id === 'authors') addEmpty();
    draw();

    add.addEventListener('click', function () {
      var row = addEmpty();
      draw();
      row.focus();
    });
    label.addEventListener('click', function () {
      if (rows.length > 0) rows[0].focus();
      else add.focus();
    });

    source.hidden = true;
    if (hint) hint.hidden = true;
    field.appendChild(group);

    return {
      /** An office writes a cable; a person writes most other things. */
      suggestKind: function () {
        if (id !== 'authors') return;
        rows.forEach(function (row) {
          row.setKind(isGovernment() ? 'organization' : 'person');
        });
      },
    };
  }

  // --- Fields of the type --------------------------------------------------

  var text = scope.querySelector('[data-scope-text]');
  var toggle = scope.querySelector('[data-all-fields]');
  var record = document.getElementById('government-record');
  var all = false;

  function fieldsOf(option) {
    return (option.getAttribute('data-fields') || '').split(' ').filter(Boolean);
  }

  var optional = (scope.getAttribute('data-optional') || '')
    .split(' ')
    .map(function (id) {
      return document.getElementById(id);
    })
    .filter(Boolean);

  // Read before the boxes for names are added, which have labels of their own.
  var labels = Array.from(form.querySelectorAll('label[for]')).map(function (label) {
    return { element: label, id: label.getAttribute('for'), usual: label.textContent };
  });

  function recordHoldsSomething() {
    return Array.from(record.querySelectorAll('input')).some(function (input) {
      return input.value.trim() !== '';
    });
  }

  function show() {
    var option = type.options[type.selectedIndex];
    var used = fieldsOf(option);
    var names = JSON.parse(option.getAttribute('data-names') || '{}');

    optional.forEach(function (control) {
      control.closest('.field').hidden =
        !all && used.indexOf(control.id) === -1 && control.value.trim() === '';
    });

    if (record) record.hidden = !all && !isGovernment() && !recordHoldsSomething();

    labels.forEach(function (label) {
      label.element.textContent = names[label.id] || label.usual;
    });

    // A group with nothing left to show has no use for its heading.
    form.querySelectorAll('fieldset').forEach(function (group) {
      var fields = Array.from(group.querySelectorAll('.field'));
      group.hidden =
        fields.length > 0 &&
        fields.every(function (field) {
          return field.hidden;
        });
    });

    text.textContent = all
      ? 'Showing every field.'
      : 'Showing the fields for: ' + option.textContent.trim() + '.';
    toggle.textContent = all ? 'Show fewer' : 'Show all fields';
  }

  var nameFields = Array.from(form.querySelectorAll('[data-names]'))
    .filter(function (field) {
      return field.classList.contains('field');
    })
    .map(namesOver);
  var help = form.querySelector('[data-names-help]');
  if (help) help.hidden = true;

  type.addEventListener('change', function () {
    if (record && isGovernment()) record.open = true;
    nameFields.forEach(function (field) {
      field.suggestKind();
    });
    show();
  });
  toggle.addEventListener('click', function () {
    all = !all;
    show();
  });

  if (record && isGovernment()) record.open = true;
  scope.hidden = false;
  show();

  // --- Today ---------------------------------------------------------------

  var accessed = document.getElementById('accessed');
  if (accessed) {
    var today = element('button', 'link-button', 'Use today’s date');
    today.type = 'button';
    today.addEventListener('click', function () {
      var now = new Date();
      accessed.value = [
        now.getFullYear(),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0'),
      ].join('-');
      accessed.dispatchEvent(new Event('input', { bubbles: true }));
    });
    accessed.insertAdjacentElement('afterend', today);
  }

  // --- The footnote --------------------------------------------------------

  var pane = document.getElementById('source-preview');
  if (!pane) return;
  var note = pane.querySelector('[data-preview-note]');
  var bibliography = pane.querySelector('[data-preview-bibliography]');
  var missing = pane.querySelector('[data-preview-missing]');
  var timer = null;
  var asked = 0;

  function preview() {
    // Nothing to cite yet: a page of commas would only be in the way.
    if (document.getElementById('title').value.trim() === '') {
      asked += 1;
      pane.hidden = true;
      return;
    }
    asked += 1;
    var mine = asked;
    var body = new URLSearchParams();
    new FormData(form).forEach(function (value, key) {
      if (typeof value === 'string') body.append(key, value);
    });
    if (pane.hasAttribute('data-source-id')) {
      body.append('sourceId', pane.getAttribute('data-source-id'));
    }
    fetch('/admin/sources/preview', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
      body: body,
    })
      .then(function (response) {
        if (!response.ok) throw new Error('The footnote could not be shown.');
        return response.json();
      })
      .then(function (cited) {
        // An answer to an earlier keystroke must not replace a later one.
        if (mine !== asked) return;
        // Sanitised on the server, in src/citations/render.ts.
        note.innerHTML = cited.note;
        bibliography.innerHTML = cited.bibliography;
        missing.textContent = 'A full footnote also needs: ' + cited.missing.join(', ') + '.';
        missing.hidden = cited.missing.length === 0;
        pane.hidden = false;
      })
      .catch(function () {
        // Signed out, or offline. An old footnote beside new text would
        // mislead, and saving says what is wrong.
        if (mine === asked) pane.hidden = true;
      });
  }

  function previewSoon() {
    window.clearTimeout(timer);
    timer = window.setTimeout(preview, 350);
  }
  form.addEventListener('input', previewSoon);
  form.addEventListener('change', previewSoon);
  // A form given back with an error has text in it and no footnote yet.
  if (pane.hidden) preview();
})();
