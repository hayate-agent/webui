# Causal push CI selection

The Forgejo workflow `dashboard-ci` runs four parallel suites (`unit`, `browser-1/3`, `browser-2/3`, `browser-3/3`) behind the single required status `dashboard-ci / check (push)`.

- **Push** (`CHECK_SCOPE=targeted`): `scripts/ci-select.mjs` computes the changed paths and runs only the tests they can causally affect. On a branch this is the whole branch delta against `origin/main`, so a later push re-tests what an earlier one changed. On `main` it is the delta from the previous main head (`before`). A suite with nothing selected finishes in seconds, without building its image.
- **Nightly** (`schedule`, 02:41 UTC) and **on demand** (`workflow_dispatch`): `CHECK_SCOPE=full` runs every unit, integration and browser test.

## Selection

Edges run from a reader to the files it depends on. They are found by scanning `dashboard`, `server`, `pi-adapter`, `hermes-adapter`, `scripts`, `test` and `docs` for:

- literal relative imports, dynamic imports and `require`;
- literal repository paths (`new URL('../x.js', import.meta.url)`, `readFile('dashboard/...')`, esbuild entry points, spawned fixtures);
- literal directories below a top-level root, such as `hermes-adapter/gateway-plugin`.

The test files selected are the transitive readers of each changed file. In addition:

- A change below `dashboard/` selects every browser and integration test, plus unit tests reading `dist/`, because they serve the UI built from it.
- Tests with a runtime-computed `import(...)` are selected by every code change, except the reviewed `EXTERNAL_DYNAMIC_IMPORTS`, which load the pinned Plugins backend or the PI runtime.
- Browser tests run only from the reviewed CI list: package.json `test:browser` plus `CI_EXTRAS` in `scripts/ci-browser.mjs`.

The full suite runs (fail closed) for any of the following:

- `package.json`, `package-lock.json`, build or CI scripts, or `.forgejo/`;
- a deleted or renamed path;
- a path outside the scanned roots and not pure documentation;
- a code file with no test reaching it;
- missing or malformed event data, creation or deletion, non-fast-forward pushes, shallow or unavailable history, an ambiguous merge base, or any selector error.

## Hung tests

Every browser file has a hard deadline (`CI_BROWSER_TIMEOUT_SECONDS`, default 480 s). When it is exceeded, the file's process group is killed and the file is named in the log.

## Verification

- `node --test test/ci-select.test.mjs` exercises the selector on temporary repositories and the real workflow wiring.
- `node --test test/ci-browser.test.mjs` exercises sharding, the targeted file filter and the deadline.
