------------------------------- MODULE Lease -------------------------------
(* The lease of openPostgresServerStore({ pool }) in packages/sync/src/postgres.ts, with      *)
(* openServer() on top: however stores of one document take over from each other, and however  *)
(* late a write lands, the database keeps one history and loses nothing it has acknowledged.  *)
(* `pnpm models:check` checks it; CONTRIBUTING.md tells how to change it.                     *)
(*                                                                                            *)
(* A lease may be taken over at any time here, expired or not. So what holds does not depend  *)
(* on clocks, on renewals or on the expiry a write checks too: those only refuse more.        *)
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS
  MaxStores,   \* How many times the document is opened, on any hosts.
  MaxEntries,  \* How many entries all stores write.
  CheckOwner,  \* FALSE checks only the epoch, which does not change on release.
  Locks        \* TRUE as in the code. FALSE as if its writes checked the lease without FOR UPDATE.

VARIABLES
  epoch,       \* The lease row: its epoch, which names the store that took it last,
  owned,       \* and whether that store still owns it, or has released it.
  checkpoint,  \* The entries that the checkpoint includes.
  rows,        \* The entries after it, as <<position, entry>>.
  phase,       \* Of each store: "unopened", "opening" with its lease taken, "open" or "failed".
  memory,      \* The entries that each store's server has.
  saved,       \* How many of those the server knows are stored, and has told its writers.
  next,        \* The position of each store's next entry.
  write,       \* The one write each store has sent, which can outlive the wait for its answer.
  created      \* How many entries exist: each is a number of its own.

vars == <<epoch, owned, checkpoint, rows, phase, memory, saved, next, write, created>>

Stores == 1..MaxStores
Idle == [state |-> "none"]

RECURSIVE InOrder(_)
InOrder(set) == IF set = {} THEN <<>>
                ELSE LET first == CHOOSE row \in set : \A other \in set : row[1] <= other[1]
                     IN <<first[2]>> \o InOrder(set \ {first})
Stored == checkpoint \o InOrder(rows)
IsPrefix(a, b) == Len(a) <= Len(b) /\ SubSeq(b, 1, Len(a)) = a

Init ==
  /\ epoch = 0 /\ owned = FALSE /\ checkpoint = <<>> /\ rows = {} /\ created = 0
  /\ phase = [s \in Stores |-> "unopened"] /\ memory = [s \in Stores |-> <<>>]
  /\ saved = [s \in Stores |-> 0] /\ next = [s \in Stores |-> 0] /\ write = [s \in Stores |-> Idle]

-----------------------------------------------------------------------------
(* What stores do *)

Take ==
  /\ epoch < MaxStores
  /\ epoch' = epoch + 1 /\ owned' = TRUE /\ phase' = [phase EXCEPT ![epoch + 1] = "opening"]
  /\ UNCHANGED <<checkpoint, rows, memory, saved, next, write, created>>

\* load() reads both tables in one snapshot. Another store may have taken the lease since.
Load(s) ==
  /\ phase[s] = "opening" /\ phase' = [phase EXCEPT ![s] = "open"]
  /\ memory' = [memory EXCEPT ![s] = Stored] /\ saved' = [saved EXCEPT ![s] = Len(Stored)]
  /\ next' = [next EXCEPT ![s] = IF rows = {} THEN 0 ELSE 1 + CHOOSE p \in 0..MaxEntries :
                (\E row \in rows : row[1] = p) /\ \A row \in rows : row[1] <= p]
  /\ UNCHANGED <<epoch, owned, checkpoint, rows, write, created>>

\* One or two entries, saved together.
Add(s) == \E count \in 1..2 :
  LET new == [i \in 1..count |-> created + i] IN
  /\ phase[s] = "open" /\ write[s] = Idle /\ created + count <= MaxEntries
  /\ created' = created + count /\ memory' = [memory EXCEPT ![s] = @ \o new]
  /\ write' = [write EXCEPT ![s] = [state |-> "sent", kind |-> "append", entries |-> new]]
  /\ UNCHANGED <<epoch, owned, checkpoint, rows, phase, saved, next>>

Compact(s) ==
  /\ phase[s] = "open" /\ write[s] = Idle /\ next[s] > 0
  /\ write' = [write EXCEPT ![s] = [state |-> "sent", kind |-> "compact", entries |-> memory[s]]]
  /\ UNCHANGED <<epoch, owned, checkpoint, rows, phase, memory, saved, next, created>>

Answer(s) ==
  /\ phase[s] = "open" /\ write[s].state = "landed"
  /\ saved' = [saved EXCEPT ![s] = Len(memory[s])]
  /\ next' = [next EXCEPT ![s] = IF write[s].kind = "append" THEN @ + Len(write[s].entries) ELSE 0]
  /\ write' = [write EXCEPT ![s] = Idle]
  /\ UNCHANGED <<epoch, owned, checkpoint, rows, phase, memory, created>>

\* The write was refused, timed out, or its answer was lost: the server writes nothing more. A write
\* that only timed out can still land.
Fail(s) ==
  /\ phase[s] = "open" /\ write[s] # Idle /\ phase' = [phase EXCEPT ![s] = "failed"]
  /\ UNCHANGED <<epoch, owned, checkpoint, rows, memory, saved, next, write, created>>

\* close(), once no answer is awaited. A host that crashes never does it: it just stops.
Release(s) ==
  /\ phase[s] = "failed" \/ (phase[s] = "open" /\ write[s] = Idle)
  /\ epoch = s /\ owned /\ owned' = FALSE /\ phase' = [phase EXCEPT ![s] = "failed"]
  /\ UNCHANGED <<epoch, checkpoint, rows, memory, saved, next, write, created>>

-----------------------------------------------------------------------------
(* What the database does with a write: one statement, which reads the tables as they are when it *)
(* starts, and takes effect later. FOR UPDATE makes it read the lease as it is then, and holds    *)
(* off Take until it has taken effect.                                                            *)

Holds(s) == epoch = s /\ owned

Start(s) ==
  /\ write[s].state = "sent"
  /\ write' = [write EXCEPT ![s] =
       [state |-> "started", kind |-> @.kind, entries |-> @.entries, sees |-> rows, held |-> Holds(s)]]
  /\ UNCHANGED <<epoch, owned, checkpoint, rows, phase, memory, saved, next, created>>

Land(s) ==
  LET w == write[s]
      added == {<<next[s] + i - 1, w.entries[i]>> : i \in 1..Len(w.entries)}
  IN
  /\ w.state = "started" /\ (IF Locks THEN epoch = s /\ (owned \/ ~CheckOwner) ELSE w.held)
  /\ IF w.kind = "append"
     THEN /\ \A new \in added, row \in rows : new[1] # row[1] \* The primary key.
          /\ rows' = rows \cup added /\ UNCHANGED checkpoint
     \* DELETE misses rows added since it started.
     ELSE /\ checkpoint' = w.entries /\ rows' = rows \ w.sees
  /\ write' = [write EXCEPT ![s] = [state |-> "landed", kind |-> w.kind, entries |-> w.entries]]
  /\ UNCHANGED <<epoch, owned, phase, memory, saved, next, created>>

-----------------------------------------------------------------------------

Next == Take \/ \E s \in Stores :
  Load(s) \/ Add(s) \/ Compact(s) \/ Answer(s) \/ Fail(s) \/ Release(s) \/ Start(s) \/ Land(s)
Spec == Init /\ [][Next]_vars

\* What a server read or told its writers is saved stays, in that order.
NothingLost == \A s \in Stores : IsPrefix(SubSeq(memory[s], 1, saved[s]), Stored)

\* No entry is stored twice, or both in the checkpoint and after it.
NothingTwice == \A i, j \in 1..Len(Stored) : Stored[i] = Stored[j] => i = j

\* The store that holds the lease has all that is stored.
HolderIsCurrent == owned /\ phase[epoch] = "open" => IsPrefix(Stored, memory[epoch])

\* A late write must not land after release, even if nobody has taken over yet.
OnlyHolderWrites == [][\A s \in Stores :
  (write[s].state = "started" /\ write'[s].state = "landed") => Holds(s)]_vars

\* A write that landed but has not been answered must survive compaction too.
HistoryGrows == [][IsPrefix(Stored, Stored')]_<<checkpoint, rows>>
=============================================================================
