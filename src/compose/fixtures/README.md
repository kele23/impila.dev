# Compose editor fixtures

YAML documents consumed by `src/compose/roundtrip.spec.ts`.

- `valid/` - realistic Compose stacks that must parse cleanly, report no
  diagnostics and survive formatting unchanged in meaning. All files are
  already in canonical formatter output except `messy-valid.yaml`, which
  exercises the formatter.
- `invalid/` - documents with deliberate YAML syntax errors, duplicate map
  keys, missing services, or unresolved service/volume/network references.
  They assert the diagnostics are specific and keep their identity after a
  format/re-parse round-trip where formatting is possible.

Fixtures are loaded with Vite `?raw` imports via `index.ts`; the invalid
YAML files are listed in `.github/config/exclude.txt` so the
`json-yaml-validate` workflow does not report them as repository errors.
