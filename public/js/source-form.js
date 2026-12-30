/**
 * Shows the fields of a source that fit its type.
 *
 * Which fields those are comes with each type, from
 * src/citations/source-fields.ts. A field that holds something is never hidden:
 * most of them print in a footnote, whatever the type. Hiding a field does not
 * take it out of the form, so what is saved is the same either way.
 */
(function () {
  'use strict';

  var type = document.getElementById('cslType');
  var scope = document.querySelector('.field-scope');
  if (!type || !scope) return;

  var text = scope.querySelector('[data-scope-text]');
  var toggle = scope.querySelector('[data-all-fields]');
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

  var labels = Array.from(type.form.querySelectorAll('label[for]')).map(function (label) {
    return { element: label, id: label.getAttribute('for'), usual: label.textContent };
  });

  function show() {
    var option = type.options[type.selectedIndex];
    var used = fieldsOf(option);
    var names = JSON.parse(option.getAttribute('data-names') || '{}');

    optional.forEach(function (control) {
      control.closest('.field').hidden =
        !all && used.indexOf(control.id) === -1 && control.value.trim() === '';
    });

    labels.forEach(function (label) {
      label.element.textContent = names[label.id] || label.usual;
    });

    // A group with nothing left to show has no use for its heading.
    type.form.querySelectorAll('fieldset').forEach(function (group) {
      var fields = Array.from(group.querySelectorAll('.field'));
      group.hidden =
        fields.length > 0 &&
        fields.every(function (field) {
          return field.hidden;
        });
    });

    text.textContent = all
      ? 'Showing every field.'
      : 'Showing the fields for: ' + option.textContent.trim().toLowerCase() + '.';
    toggle.textContent = all ? 'Show fewer' : 'Show all fields';
  }

  type.addEventListener('change', show);
  toggle.addEventListener('click', function () {
    all = !all;
    show();
  });

  scope.hidden = false;
  show();
})();
