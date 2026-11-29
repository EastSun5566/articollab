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

`PORT` changes the port. Notes are saved in `data/`, one directory per note.

## What each file does

| File | |
| --- | --- |
| [`src/schema.ts`](src/schema.ts) | The shape of a note, shared by the browser and the server: a Text with StarterKit's marks and paragraph types. |
| [`src/main.tsx`](src/main.tsx) | Connects to the note named in the URL over WebSocket, keeps unsent edits in IndexedDB, and renders the app. Each tab is its own writer. |
| [`src/App.tsx`](src/App.tsx) | The Tiptap editor bound to the note with `ArticollabText`, the save status, and the other writers' carets. |
| [`src/presence.ts`](src/presence.ts) | What each writer shares while connected (its selection), checked on both sides. |
| [`server/server.ts`](server/server.ts) | One Node.js server: Articollab's sync host under `/sync/`, and the app itself, through Vite in development or from `dist/`. |
| [`server/policy.ts`](server/policy.ts) | The server's rule for every edit: links must use `http:` or `https:`. Try setting a `javascript:` link: it disappears. |
| [`server/node-fetch.ts`](server/node-fetch.ts) | Runs the sync host, a Fetch API handler, under `node:http`. A framework such as Hono does this for you. |

`npm test` starts the server and checks that two writers converge, that the server drops unsafe links, and that a note survives a restart. `npm run check` type-checks everything.

## Next steps

- **Sign-in.** Pass `authorizeDocument` and `authorize` to `createSyncHost` in `server/server.ts` to decide who may open and edit each note. See [Serve many documents](https://eastsun5566.github.io/articollab/#/sync?id=serve-many-documents).
- **Undo.** Create an undo manager and pass it as `history` to `ArticollabText`. See [Tiptap](https://eastsun5566.github.io/articollab/#/tiptap).
- **Images and rules.** Add inline images or horizontal rules as [embeds](https://eastsun5566.github.io/articollab/#/tiptap?id=images-and-mentions).
- **Postgres.** Replace the file store with a Postgres store on a pool, so several servers can share the notes. See [Persist the server](https://eastsun5566.github.io/articollab/#/sync?id=persist-the-server).
- **Your own rules.** Change `server/policy.ts` to check, change or refuse any edit. See [Server policy](https://eastsun5566.github.io/articollab/#/server-wire).

If you delete `data/`, also clear the site's storage in the browser: a browser keeps its writer for a note, and that writer belongs to the deleted note.
