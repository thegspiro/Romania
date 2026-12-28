/**
 * Several HTML files at once.
 *
 * The server takes one file to a request, so this sends them one after another
 * and then shows the list. Without it the form still sends one.
 */
(function () {
  'use strict';

  var form = document.getElementById('text-upload');
  var status = document.getElementById('text-upload-status');
  if (!form || !status) return;
  var input = form.querySelector('input[type="file"]');
  input.multiple = true;
  form.querySelector('label[for="file"]').textContent = 'HTML files';

  form.addEventListener('submit', function (event) {
    var files = Array.from(input.files || []);
    if (files.length < 2) return;
    event.preventDefault();
    var button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    var refused = [];

    files
      .reduce(function (before, file, index) {
        return before.then(function () {
          status.textContent = 'Sending ' + (index + 1) + ' of ' + files.length + ': ' + file.name;
          var body = new FormData();
          // The token goes first: the server reads it before the file.
          body.append('_csrf', form.querySelector('[name="_csrf"]').value);
          body.append('file', file);
          return fetch(form.action, { method: 'POST', credentials: 'same-origin', body: body })
            .then(function (response) {
              if (!response.ok) refused.push(file.name);
            })
            .catch(function () {
              refused.push(file.name);
            });
        });
      }, Promise.resolve())
      .then(function () {
        if (refused.length === 0) {
          window.location.assign('/admin/source-texts');
          return;
        }
        button.disabled = false;
        input.value = '';
        status.textContent =
          'Not sent: ' + refused.join(', ') + '. The others are in the list; reload to see them.';
      });
  });
})();
