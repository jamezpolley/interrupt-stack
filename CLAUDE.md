# CLAUDE.md

An installable offline-first PWA (a push/pop stack of what you're working on) with a small Bun and SQLite sync server. See `README.md` for what it does and how it is run.

## Commands

- `bun test` runs every test. Run it before pushing.
- `bun server/main.ts` starts the server (`bun run start`).
- Bun is pinned in `mise.toml`.

## How the code is arranged

- The **actions log** is the only source of truth. It is append-only; everything shown is derived from it.
- `web/reduce.js` is the reducer, shared by the server and the client. Do not duplicate its rules elsewhere.
- `web/rows.js` turns reducer state into the flat rows the screens and `/api/state` read.
- `server/store.ts`, `server/actions.ts` and `server/app.ts` are the server. The client syncs with `POST /api/sync`.

## Words

`docs/glossary.md` says what each term means in the code, on the wire and on screen. Use its terms. For example, a stay is called an interval only inside the reducer, rows carry the person's times as `startAt`, `endAt` and `at`, and `ts` is only an action's server receipt time. Add a new term to the glossary in the same change that introduces it.

## Changes to the app shell

Bump `CACHE` in `web/sw.js` whenever a shell file (the `SHELL` list) changes, in content or in the list. The fetch handler serves the cached copy first and refreshes it in the background, and a new `CACHE` name is what makes the service worker reinstall the shell and delete the old caches on activate. Stacked branches each bump it, so a rebase renumbers it.

## Pull requests

- Open the PR as soon as the branch is pushed, stacked on the open PRs (base it on the head of the stack, not `main`).
- Rebase; never merge `main` or a lower branch into a branch.
- Use `--force-with-lease`, and only on the branch being rebased.
- Stacked PRs merge with `gh stack merge <top PR> --merge --yes`, not `gh pr merge`.
