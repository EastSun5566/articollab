# Articollab

Articollab lets people edit the same document in a TypeScript app. Each client shows its own edits immediately. The server puts edits in order and can accept, change or reject them.

These guides follow `main`. For the packages installed from npm at 0.25.0, use the [0.25.0 guides](https://github.com/EastSun5566/articollab/tree/v0.25.0/docs). To try tables, sync protocol 4 or `flushLocal()`, [build from source](quick-start.md#run-the-development-build).

## When to use it

On a task board, you can show a card move as soon as someone drags it. The server can still decide whether the move is allowed. Use the same [document schema](collections.md) on the server and each client.

## Connect your application

- Use the [sync adapter](sync.md) to send edits over HTTP or WebSocket and [save server data](sync.md#persist-the-server) to files or Postgres.
- Read document state with the [React hooks](react.md).
- Give edits such as "add a ticket" a name with [actions](actions.md), so the server can work them out again on the latest document.
- Build a [board or a file tree](boards-and-trees.md) whose items people move and put in order, or a [table](tables.md) that several people edit at once.
- Connect an editor with [ProseMirror](prosemirror.md), [Tiptap](tiptap.md) or [CodeMirror](codemirror.md). Use [comment threads](comments.md) to attach a discussion to text.

Your app authenticates users, grants access and ties each saved writer to the right document. Before 1.0, [compatibility and upgrades are not guaranteed](upgrading.md#compatibility-before-10). [Rehearse the deployment and recovery](upgrading.md#rehearse-a-release-candidate) before changing versions.

[Next: Quick start](quick-start.md)
