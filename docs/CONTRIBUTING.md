## Can I create a pull request for impila?

impila is a rebrand of a fork of [Dockge](https://github.com/louislam/dockge) (see `README.md`). This guide is inherited from the upstream project; the final review policy for impila is set by the fork maintainer.

Yes or no, it depends on what you will try to do. Since I don't want to waste your time, be sure to **create open a discussion, so we can have a discussion first**. Especially for a large pull request or you don't know if it will be merged or not.

Here are some references:

### ✅ Usually accepted:
- Bug fix
- Security fix
- Adding new language files (see [these instructions](https://github.com/louislam/dockge/blob/master/src/lang/README.md))
- Adding new language keys: `$t("...")`

### ⚠️ Discussion required:
- Large pull requests
- New features

### ❌ Won't be merged:
- A dedicated PR for translating existing languages (see [these instructions](https://github.com/louislam/dockge/blob/master/src/lang/README.md))
- Do not pass the auto-test
- Any breaking changes
- Duplicated pull requests
- Buggy
- UI/UX is not close to impila
- Modifications or deletions of existing logic without a valid reason.
- Adding functions that is completely out of scope
- Converting existing code into other programming languages
- Unnecessarily large code changes that are hard to review and cause conflicts with other PRs.

The above cases may not cover all possible situations.

I (@louislam) have the final say. If your pull request does not meet my expectations, I will reject it, no matter how much time you spend on it. Therefore, it is essential to have a discussion beforehand.

I will assign your pull request to a [milestone](https://github.com/louislam/dockge/milestones), if I plan to review and merge it.

Also, please don't rush or ask for an ETA, because I have to understand the pull request, make sure it is no breaking changes and stick to my vision of this project, especially for large pull requests.

## Project Styles

I personally do not like something that requires so many configurations before you can finally start the app.

- Settings should be configurable in the frontend. Environment variables are discouraged, unless it is related to startup such as `DOCKGE_STACKS_DIR`
- Easy to use
- The web UI styling should be consistent and nice
- No native build dependency

## Coding Styles

- 4 spaces indentation
- Follow `.editorconfig`
- Follow the oxc tooling (`oxlint` + `oxfmt`)
- Methods and functions should be documented with JSDoc

## Name Conventions

- Javascript/Typescript: camelCaseType
- SQLite: snake_case (Underscore)
- CSS/SCSS: kebab-case (Dash)

## Tools

- [`Node.js`](https://nodejs.org/) >= 24.0.0
- [`pnpm`](https://pnpm.io/) 11
- [`git`](https://git-scm.com/)
- IDE with EditorConfig support and oxc tooling for `oxlint`/`oxfmt` (I am using [`IntelliJ IDEA`](https://www.jetbrains.com/idea/))
- A SQLite GUI tool (f.ex. [`SQLite Expert Personal`](https://www.sqliteexpert.com/download.html) or [`DBeaver Community`](https://dbeaver.io/download/))

## Install Dependencies for Development

```bash
pnpm install
```

## Dev Server

```bash
pnpm dev
```

It binds to `0.0.0.0:5000` by default and serves the Vue client, the Nitro API and the realtime
endpoint from one Vite + Nitro process. Vite HMR is active and changes under `server/` are
picked up by Nitro's dev reload. You can use the Vue.js devtools Chrome extension for debugging.

Production is compiled into `.output/` (Vue client + Nitro server):

```bash
pnpm build
pnpm preview
pnpm start
```

Project layout: `src/` Vue client, `server/` Nitro backend, `common/` shared code,
`public/` static assets, `scripts/` helpers, `docs/` documentation.

## Database Migration

The backend uses Node 24's built-in `node:sqlite`. Schema migrations are ordered entries in
`server/db/migrations.ts` and run automatically on startup; the applied version is stored in
`PRAGMA user_version`. Add new migrations at the end of the list; do not edit migrations that
have already shipped. To back up a running instance, copy `<dataDir>/dockge.db` together with
its `-wal`/`-shm` files (the DB is checkpointed and closed on shutdown).

## Dependencies

Both frontend and backend share the same package.json. However, the frontend dependencies are eventually not used in the production environment, because it is usually also baked into dist files. So:

- Frontend dependencies = "devDependencies"
    - Examples: vue, tailwindcss
- Backend dependencies = "dependencies"
    - Examples: nitro, jsonwebtoken
    - The SQLite driver is Node's built-in `node:sqlite` (no dependency; no native sqlite build)
- Development dependencies = "devDependencies"
    - Examples: oxlint, oxfmt, vite

### Update Dependencies

Should only be done by the maintainer.

```bash
pnpm update
````

It should update the patch release version only.

Patch release = the third digit ([Semantic Versioning](https://semver.org/))

If for security / bug / other reasons, a library must be updated, breaking changes need to be checked by the person proposing the change.

## Translations

Please add **all** the strings which are translatable to `src/lang/en.json` (If translation keys are omitted, they can not be translated).

**Don't include any other languages in your initial Pull-Request** (even if this is your mother tongue), to avoid merge-conflicts between weblate and `master`.  
The translations can then (after merging a PR into `master`) be translated by awesome people donating their language skills.

If you want to help by translating Uptime Kuma into your language, please visit the [instructions on how to translate using weblate](https://github.com/louislam/uptime-kuma/blob/master/src/lang/README.md).

## Spelling & Grammar

Feel free to correct the grammar in the documentation or code.
My mother language is not English and my grammar is not that great.
