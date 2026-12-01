# Articollab

Build collaborative state in TypeScript. Each client shows its own edits at once, and the server decides the final order and result.

Articollab 0.12 and later use scoped npm packages. For Articollab 0.11 and its original import paths, see the [0.11 documentation](https://github.com/EastSun5566/articollab/tree/v0.11.0/docs).

## When to use it

Use Articollab when the server must be able to accept, change or reject edits. For example, a task board can show a card move immediately while the server checks whether the move is allowed.

Pick [collections](collections.md) for what you store: a whole JSON value, an ordered list, text with optional formatting, keyed values or counts. Every client uses the same document schema.

## Connect your application

Use the [sync adapter](sync.md) to carry edits and commits over HTTP or a WebSocket, or write your own transport. In React, read them with the [hooks](react.md); edit formatted text in [ProseMirror](prosemirror.md) or [Tiptap](tiptap.md), and plain text or code in [CodeMirror](codemirror.md). Attach [comment threads](comments.md) to text in any of them.

Your application still owns authentication, where the server is saved (a [server store](sync.md#persist-the-server) writes it to files or Postgres) and making sure each writer opens the right document. When you change versions with saved data, read [Upgrading](upgrading.md).

To start from a working app, copy the [Tiptap and React starter](https://github.com/EastSun5566/articollab/tree/main/templates/tiptap-react#readme).

[Next: Quick start](quick-start.md)
