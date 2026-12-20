<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img alt="Tunako Notes" src=".github/assets/logo.svg" height="48">
  </picture>
</p>

**Collaborative pages, wiki and notes.** Tunako Notes is one of the sixteen apps of [Tunako](https://tunako-app.github.io/landing/), a suite of business apps with one account, one look, and links between the apps instead of copies, made by the team behind [Invoicerr](https://invoicerr.app).

> [!NOTE]
> Tunako Notes is in development: the first version below runs, but nothing here is a promise of a date.

## What works now

Everything below is built and covered by integration tests against the real PostgreSQL, NATS and OpenFGA (and a real Hocuspocus client for live editing).

- **Pages are Markdown**, stored as Markdown in Notes' own database, never as a tree of blocks: CommonMark with GitHub tables and task lists, plus the four conventions of the contract (a link to a page is a link to its URN, a card is a URN alone in its paragraph, a mention is `<@userId>`, a callout is `> [!INFO]`). The block editor is only a way of showing and typing that Markdown.
- **Editor.** TipTap with the `/` menu, `[[` to link a page, `@` to mention, Markdown shortcuts, tables, task lists, callouts, live cards of the other apps' objects, a table of contents.
- **Live co-editing.** A Hocuspocus server on `/collab` (same port as the API), authenticated with the user's own token, a reader connected read only. The Yjs state is only a session cache: it is built from the Markdown when the first editor opens a page and written back as Markdown (and as a version) after the last edit. `PUT /api/pages/{id}/content` is applied as one Yjs transaction when somebody is editing.
- **Spaces.** One per team (made when ID announces a People group), one for the company, one personal "Mes notes" per employee (made on `people.employee.joined`, archived and handed over on `people.employee.left`), restricted spaces, rights by ID group in four levels (OpenFGA tuples on `space`, a page takes its space's).
- **Page tree** with drag and drop, breadcrumb, links that survive a rename or a move, **backlinks**, relations to other apps' objects (`GET /api/pages?linkedTo=`).
- **Versions** with a line diff and restore, **trash** (30 days, adjustable) with restore and the `.deleted` event when a page goes for good, **comments** with `@mentions` (people who cannot see the page are told, not notified), **search** with rights checked on every hit, accent-insensitive.
- **Meeting notes** made from a Mail event (read with the caller's token, the note is added to the event's linked documents), **templates**, **quick notes** into "Mes notes". Actions found in a note (a `/task` line, an open checkbox, a line under "Actions", "X doit ...") are sent to Tasks only when somebody validates them; the task URN goes on the line and the checkbox and the task are then one, in both directions.
- **Arrival checklist**: an arrival project of Tasks becomes a "Bienvenue" page of the company space whose lines are its tasks.
- **Export** of a space or all of Notes as a ZIP of Markdown files laid out like the tree, with relative links and Drive attachments copied in.
- **Admin**: settings (who creates spaces, default rights, retention, attachment size, departure), company templates, journal.
- **Cards** for `notes:space` and `notes:page` (`GET /api/refs/describe`), events through the outbox, a French UI that follows the validated mockups, with a phone layout and a quick capture screen.

Not built yet (V2 or later in the spec): favourites and "à lire", read receipts, review dates, rights on a single page, external guests and web publishing, import from Notion, Confluence and OneNote, AI, offline mode, a CRM-account block in the meeting note (the API is there: `PUT /api/pages/{id}/relations`).

## Run it locally

Needs Node 22.22+ (or 24) and a checkout of [tunako-app/platform](https://github.com/tunako-app/platform) next to this one (`../platform`, built: `npm ci && npm run build`). Live editing runs inside the Notes process, so there is no extra engine to start.

```sh
# 1. the shared services (PostgreSQL :5132, NATS :5122, OpenFGA :5180, Meilisearch :5177)
(cd ../platform && npm run stack:services && npm run seed)

# 2. Notes
npm install --install-links
npm run build
npm start                     # http://localhost:5109 (API under /api, live editing on /collab, SPA at /)
npm test                      # integration tests against the services above
```

While developing the SPA: `npm run dev:web` (Vite on :5173, proxying `/api` and the `/collab` WebSocket to :5109). Sign-in goes through Tunako ID (`http://localhost:5100`); the tests sign their own tokens with a local JWKS and publish synthetic events, so they need neither ID nor the other apps.

During development `package.json` points at `../platform/packages/*` with `file:` links. Install with `npm install --install-links` (delete `node_modules/@tunako` first if it exists, or npm keeps a stale copy).

## Environment variables

The kit's own variables apply (`DATABASE_URL`, `NATS_URL`, `OPENFGA_URL`, `OIDC_ISSUER`, `OIDC_JWKS_URL`, `TUNAKO_ORG`, `TUNAKO_APPS`, `APP_URL_<APP>`, `HOST`, `PORT`, `OUTBOX_RELAY`...). Notes adds:

| Variable | Default | What it does |
| --- | --- | --- |
| `COLLAB_DEBOUNCE_MS` | `2000` | How long after the last keystroke a live session writes its Markdown back |
| `COLLAB_MAX_DEBOUNCE_MS` | `60000` | The longest a live session goes without writing |
| `SNAPSHOT_MINUTES` | `5` | Edits closer than this share one history entry |
| `PAGE_EVENT_SECONDS` | `60` | `page.updated` is published at most this often for one page |
| `MAINTENANCE_SECONDS` | `30` | Held-back events, departures that came due, trash and version retention. `0` = never |
| `NOTES_BACKGROUND` | on | `off` stops the timers in this process |

Notes calls the other apps with the caller's own token (Mail for the event of a meeting note, Tasks for actions, Drive for exports, ID for group names), at the URLs of `APP_URL_<APP>`, and only for the apps `TUNAKO_APPS` enables.

## Notes on the design

- **Rights.** A space has an `owner` and grants (`reader`, `commenter`, `editor`, `admin`) to users, ID groups or the organization. Notes never writes `organization#member` on a restricted space, so nobody outside the groups named can see it, its pages, its search hits or the links that lead to it, an organization admin included (an admin manages a space, they do not read it). OpenFGA tuples are written after the database commit for now.
- **Versions.** `pages.version` counts every write of the Markdown. The history keeps one entry per run of edits less than five minutes apart, and the creation entry is never folded into.
- **Events.** `page.updated` is held back to once a minute per page and carries the people newly mentioned.

## Image

Pushing a tag `v*` (for example `git tag v2026.12.1 && git push origin v2026.12.1`) runs `.github/workflows/release.yml`,
which publishes `ghcr.io/tunako-app/notes:<version>` and `:latest` for `linux/amd64` and `linux/arm64`, with a provenance
attestation. The image listens on port 5109.

## How it fits in the suite

- One account for every app, through [Tunako ID](https://github.com/tunako-app/id).
- One look, from the [Tunako brand](https://github.com/tunako-app/brand): the same type, colours and components in every app.
- Links instead of copies: what Notes shares with another app is a link to the original, not a duplicate.

## The mark

<img src=".github/assets/mark.svg" width="64" height="64" alt="">

The sticky note peels off its corner. Every Tunako app cuts the same rounded plane along the same two faults, and the piece that says what the app does takes its family colour, here the Create family. The logos come from the [brand repository](https://github.com/tunako-app/brand).

## The sixteen apps

| | App | What it is |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/tunako-app/chat/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Chat](https://github.com/tunako-app/chat) | Team chat and video calls. |
| <img src="https://raw.githubusercontent.com/tunako-app/mail/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Mail](https://github.com/tunako-app/mail) | Mail, calendars, contacts and booking pages. |
| <img src="https://raw.githubusercontent.com/tunako-app/crm/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako CRM](https://github.com/tunako-app/crm) | Client accounts, contacts and the sales pipeline. |
| <img src="https://raw.githubusercontent.com/tunako-app/ai/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako AI](https://github.com/tunako-app/ai) | One AI chat for the whole company. |
| <img src="https://raw.githubusercontent.com/tunako-app/docs/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Docs](https://github.com/tunako-app/docs) | Documents, spreadsheets and presentations. |
| <img src="https://raw.githubusercontent.com/tunako-app/notes/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Notes](https://github.com/tunako-app/notes) | Collaborative pages, wiki and notes. |
| <img src="https://raw.githubusercontent.com/tunako-app/drive/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Drive](https://github.com/tunako-app/drive) | File storage, sharing and archiving. |
| <img src="https://raw.githubusercontent.com/tunako-app/tasks/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Tasks](https://github.com/tunako-app/tasks) | Tasks and projects. |
| <img src="https://raw.githubusercontent.com/tunako-app/forms/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Forms](https://github.com/tunako-app/forms) | Internal and public forms and surveys. |
| <img src="https://raw.githubusercontent.com/tunako-app/home/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Home](https://github.com/tunako-app/home) | The start page that links every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/expenses/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Expenses](https://github.com/tunako-app/expenses) | Expense reports. |
| <img src="https://raw.githubusercontent.com/tunako-app/people/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako People](https://github.com/tunako-app/people) | Simple HR. |
| <img src="https://raw.githubusercontent.com/tunako-app/vault/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Vault](https://github.com/tunako-app/vault) | A password manager for teams. |
| <img src="https://raw.githubusercontent.com/tunako-app/id/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako ID](https://github.com/tunako-app/id) | One account for every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/devices/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Devices](https://github.com/tunako-app/devices) | Company computers, set up and signed in with Tunako ID. |
| <img src="https://raw.githubusercontent.com/tunako-app/sign/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Sign](https://github.com/tunako-app/sign) | Electronic signature of documents. |

## Licence

[AGPL-3.0](LICENSE). The Tunako name and logos are not licensed for reuse.
