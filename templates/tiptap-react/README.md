# Articollab + Tiptap + React starter

A small collaborative notes app: several people edit the same note at once, see each other's carets, keep editing offline, and the server decides which edits are allowed.

It installs the published [Articollab](https://eastsun5566.github.io/articollab/) packages from npm.

## Start

Use Node.js 24 or later.

```sh
npx degit EastSun5566/articollab/templates/tiptap-react my-notes
cd my-notes
npm install
npm run dev
```

Open http://localhost:5173 in two windows and type in both. Each path is its own note: `/welcome`, `/meeting-notes`, …

To run it as in production:

```sh
npm run build
npm start
```

`PORT` changes the port. Notes are saved in `data/`, one directory per note. `data/.session-secret` and `data/.writers.json` hold the sessions, which is why note names cannot start with a dot.

## What each file does

| File | |
| --- | --- |
| [`src/schema.ts`](src/schema.ts) | The shape of a note, shared by the browser and the server: a Text with StarterKit's marks and paragraph types. Its `version` turns away a tab running an earlier version at its first edit; raise it when edits made by older code are no longer safe ([Deploying a new schema](https://eastsun5566.github.io/articollab/#/recovery?id=deploying-a-new-schema)). |
| [`src/main.tsx`](src/main.tsx) | Connects to the note named in the URL over WebSocket, keeps unsent edits in IndexedDB, and renders the app. Each tab is its own writer. |
| [`src/App.tsx`](src/App.tsx) | The Tiptap editor bound to the note with `ArticollabText`, the save status, and the other writers' carets. |
| [`src/presence.ts`](src/presence.ts) | What each writer shares while connected (its selection), checked on both sides. |
| [`server/server.ts`](server/server.ts) | One Node.js server: Articollab's sync host under `/sync/`, and the app itself, through Vite in development or from `dist/`. |
| [`server/policy.ts`](server/policy.ts) | The server keeps `http:` and `https:` links and drops links with other schemes. Text typed in a paragraph that another writer drags elsewhere at the same time follows it ([Keep typing in a moved paragraph](https://eastsun5566.github.io/articollab/#/concurrency?id=keep-typing-in-a-moved-paragraph)). Text typed into text that another writer deleted at the same time goes with it, whichever edit arrives first ([Delete what was typed into deleted text](https://eastsun5566.github.io/articollab/#/concurrency?id=delete-what-was-typed-into-deleted-text)). |
| [`server/sessions.ts`](server/sessions.ts) | Gives each browser an anonymous session in a signed cookie, and records which session opened each writer. Replace it with your own sign-in. |

`npm test` starts the server and checks that two writers converge, that the server keeps an HTTPS link and drops a disallowed link, that a note survives a restart, and that a browser cannot use another browser's writer. It also checks the policy against two writers' concurrent edits, in both arrival orders. `npm run check` type-checks everything.

## Who is writing

Each browser gets an anonymous session in a signed, `HttpOnly` cookie when it loads the page, and every sync request carries it. When a browser opens a writer for a note, the server records that session as the writer's owner (`registered`). Later requests that name the writer must come from the same session (`authorize`). Without this, anyone who can open a note could send edits as another writer, since writer IDs are numbered in order. See [Authenticate writers](https://eastsun5566.github.io/articollab/#/sync?id=authenticate-writers).

On first startup, the starter publishes the completed signing key at `data/.session-secret` using a hard link so concurrent starts share one key. To supply your own key, including on filesystems without hard-link support, generate a random value with `openssl rand -base64 32` and set it as `SESSION_SECRET`. The value must be at least 32 bytes. Changing the key invalidates existing sessions.

When serving the app over HTTPS, set `SESSION_COOKIE_SECURE=true` on the Node server, including when a reverse proxy handles HTTPS. The starter sets the `Secure` cookie attribute and keeps existing session IDs when browsers reload. Leave the variable unset for local HTTP.

To use real accounts, replace `sessionOf` and `issue` in `server/sessions.ts` with your sign-in, keep the checks in `server/server.ts`, and decide in `authorizeDocument` who may open which note.

## Updating from an earlier version

From Articollab 0.17, the editor writes a paragraph you drag elsewhere as a move. A server running Articollab 0.16 refuses that edit, so update the server together with the page. Notes saved in `data/` by 0.16 still load, and tabs still running the earlier page keep working until they reload.

If the updated app cannot use a checkpoint saved in this browser, it pauses before syncing. Use **Download checkpoint** to save a JSON copy of the checkpoint and its unsent edits for manual recovery with a compatible version. The app keeps the draft in the browser until you confirm **Discard and start fresh**.

If the browser cannot read the stored entry, the app leaves it in place and offers to reload.

While the connection retries, you can keep editing offline. If sync stops, the page disables editing. Use **Download draft** before leaving to keep a JSON checkpoint of the current document and pending edits, even if the last IndexedDB save failed. Keep the file private. It includes the writer's session. Copy any input the editor reports separately, as it never reached the document. Reloading can only restore what reached IndexedDB.

## Next steps

- **Sign-in.** Replace the anonymous sessions with your own accounts, as [Who is writing](#who-is-writing) describes, and decide in `authorizeDocument` who may open each note.
- **Undo.** Create an undo manager and pass it as `history` to `ArticollabText`. See [Tiptap](https://eastsun5566.github.io/articollab/#/tiptap).
- **Images and rules.** Add inline images or horizontal rules as [embeds](https://eastsun5566.github.io/articollab/#/tiptap?id=images-and-mentions).
- **Postgres.** Replace the file store with a Postgres store on a pool, so several servers can share the notes. See [Persist the server](https://eastsun5566.github.io/articollab/#/sync?id=persist-the-server).
- **Your own rules.** Change `server/policy.ts` to check, change or refuse any edit. See [Server policy](https://eastsun5566.github.io/articollab/#/server-wire).

If you intentionally reset `data/`, back up any drafts you want to keep before clearing the site's storage. The saved writers belong to the original notes.
