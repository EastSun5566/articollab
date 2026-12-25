# Performance

Most edits take well under a millisecond, even in large documents. This page lists the few cases that get slow as a document grows, and what to do about them.

## Measured numbers

These numbers come from Articollab 0.17 with Node 26, on a 4-core Intel Xeon (2.3 GHz) Linux virtual machine. Every time is the median, in milliseconds. Your times depend on the machine, so compare two runs on the same machine. To run the benchmarks yourself, see [Benchmarks](https://github.com/EastSun5566/articollab/blob/main/CONTRIBUTING.md#benchmarks).

### Fast at any size

| Operation | 50,000 items or characters |
| --- | ---: |
| Insert one List item or one character | 0.06 ms |
| Move a List item, with or without an observer | 0.1 ms |
| Receive another writer's List move, with an observer | 0.1 ms |
| Type one key in ProseMirror, without layout or paint | 0.9 ms locally, 0.7 ms for the other writer |

### Slower as the document grows

| Operation | 1,000 | 10,000 | 50,000 |
| --- | ---: | ---: | ---: |
| Read a whole List with `toArray()` | 0.2 ms | 2 ms | 11 ms |

| Operation | 2,048 characters | 8,192 characters |
| --- | ---: | ---: |
| Type one key after pasting text, then deleting its second half | 1.5 ms | 1.5 ms |
| Type one key after pasting text, then deleting every other character | 11 ms | 149 ms |

| Fragmented Text, with 1 deleted character for every 4 kept | 50,000 | 100,000 |
| --- | ---: | ---: |
| Decode and restore a client checkpoint | 0.21 s | 0.43 s |
| Memory the client keeps | 23 MB | 45 MB |
| Server checkpoint size as JSON / gzip | 4.6 MB / 0.24 MB | 9.3 MB / 0.5 MB |

## What to do

**Several moves in one transaction.** A single `move()` on an observed List reports only that move. When one transaction moves more than once, or moves and also edits the same List, observers compare the whole List, which takes about 300 ms at 50,000 items. If the moves need not be one batch, make them one at a time. Articollab 0.17.1 and earlier compare the whole List for every local move on an observed List.

**Reading the whole document.** `toArray()` and `toString()` copy everything. Reading a whole 50,000-item List costs more than 100 edits. Instead, update the view from change events. See [Update a list view incrementally](transactions.md#update-a-list-view-incrementally). In React, select only the value a component needs. See [React](react.md).

**Finding a Map's values by a field.** Going through a Map to find the cards of a column or the files of a folder takes longer as the Map grows, and a tree does it once per folder. Use an [index](collections.md#group-and-order-the-keys): with 10,000 cards in three columns, moving a card and reading its column again takes about 0.2 ms. The first read of an index takes about 15 ms.

**Text with many scattered deletions.** A Text keeps every deleted character's ID, so later edits can be placed correctly. When deletions are scattered, typing slows down. In the table above, at 8,192 characters, typing is about 100 times slower when every other character was deleted than when one block was deleted, and the gap grows with the document. This happens with long, heavily edited documents. Splitting one very long Text into several, such as one per section, keeps each part smaller.

**Restoring a checkpoint.** Pass the object `decodeClientCheckpoint` or `decodeServerCheckpoint` returned straight to `createClient` or `createServer`. They then skip checking it again. A copy of it, even an identical one, is checked again, which doubles the time. Articollab 0.17.1 and earlier check every checkpoint twice, which makes restoring take about twice as long and briefly holds two copies of its state in memory.

**Saved size.** Checkpoints are JSON with repeated field names, and gzip makes them about 19 times smaller. Restoring takes about the same time either way, because decoding takes most of it. Compress checkpoints in your store if storage or transfer size matters.

**Server policies.** A `resolve` function runs for every batch, in the document's write queue. If it rebuilds a view of the whole document each time, every write gets slower as the document grows, and so does every writer waiting in the queue. Read a Map through an [index](collections.md#group-and-order-the-keys), or check only [the keys the batch changes](server-wire.md#check-only-what-changed). The `concurrent` helpers also take longer when more commits from other writers landed after the state the batch was written on. For example, on 10,000 characters, `followMoves` takes 6 ms with 10 such commits and 14 ms with 1,000.

[Previous: Upgrading](upgrading.md) · [Next: FAQ](faq.md)
