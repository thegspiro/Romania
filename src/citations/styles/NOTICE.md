# Vendored Citation Style Language files

These files are **not** part of this project's source code. They are vendored,
unmodified, from the Citation Style Language project so that citation rendering
works offline and produces byte-identical output across deployments.

| File | Upstream | License |
| --- | --- | --- |
| `chicago-notes-bibliography-17th-edition.csl` | [citation-style-language/styles](https://github.com/citation-style-language/styles) | CC BY-SA 3.0 |
| `locales-en-US.xml` | [citation-style-language/locales](https://github.com/citation-style-language/locales) | CC BY-SA 3.0 |

The style currently vendored is **Chicago Manual of Style, 17th edition (notes
and bibliography)**, the edition the dissertation follows. To move to the 18th,
vendor upstream's `chicago-notes-bibliography.csl` instead and change the name
in `src/citations/render.ts` and `worker/jobs/manuscript_compile.py` together:
the web pages and the compiled documents must render through one style. The
most visible difference is that the 17th gives a book's place of publication
and the 18th does not.

## Updating

Do not hand-edit these files. Replace them from upstream:

```sh
cd src/citations/styles
curl -sSfL -o chicago-notes-bibliography-17th-edition.csl \
  https://raw.githubusercontent.com/citation-style-language/styles/master/chicago-notes-bibliography-17th-edition.csl
curl -sSfL -o locales-en-US.xml \
  https://raw.githubusercontent.com/citation-style-language/locales/master/locales-en-US.xml
```

Then run `npm test`. The citation fixture tests in `tests/unit/citations.test.ts`
exist to catch formatting changes introduced by a style update, so review any
resulting diffs deliberately rather than updating the expected strings on
autopilot — a changed expectation means every citation on the site changed too.
