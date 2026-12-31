---------------------------- MODULE GroupCommit ----------------------------
(* applyWrites() in packages/sync/src/http-handler.ts. One valid batch per
   writer, submitted any number of times over either transport. Requests in
   a group are applied in order. Other groups and reads wait until its save
   finishes. A transport can lose any reply and retry after a restart. *)
EXTENDS Naturals, Sequences

CONSTANTS Writers, MaxGroup, CheckGroupStart
VARIABLES log, saved, group, replies, failed
vars == <<log, saved, group, replies, failed>>

Init ==
  /\ log = <<>> /\ saved = <<>>
  /\ group = <<>> /\ replies = <<>> /\ failed = FALSE

Contains(entries, batch) == \E i \in DOMAIN entries : entries[i] = batch

\* A retry gets the serverSeq of the original commit. Comparing with the
\* sequence just before this request misses other copies in this group.
Apply(batch) ==
  LET next == IF Contains(log, batch) THEN log ELSE Append(log, batch)
      seq == CHOOSE i \in DOMAIN next : next[i] = batch
      before == IF CheckGroupStart THEN Len(saved) ELSE Len(log)
  IN
  /\ ~failed /\ Len(group) < MaxGroup
  /\ log' = next
  /\ group' = Append(group, [id |-> batch, needsSave |-> seq > before])
  /\ UNCHANGED <<saved, replies, failed>>

\* A failed flush stops the handler. A retry of an earlier saved batch
\* still succeeds. 204 means accepted, not that a writer has seen its commit.
Finish(ok) ==
  /\ group # <<>> /\ (ok \/ log # saved)
  /\ saved' = IF ok THEN log ELSE saved
  /\ replies' = [i \in DOMAIN group |->
       [id |-> group[i].id, status |-> IF ok \/ ~group[i].needsSave THEN 204 ELSE 500]]
  /\ failed' = ~ok /\ group' = <<>>
  /\ UNCHANGED log

\* After a crash the whole flush may have landed without a reply, or none
\* of it. The handler starts from the recovered log in either case.
Restart ==
  /\ saved' \in {log, saved} /\ log' = saved'
  /\ group' = <<>> /\ replies' = <<>> /\ failed' = FALSE

Next == (\E b \in 1..Writers : Apply(b)) \/ Finish(TRUE) \/ Finish(FALSE) \/ Restart
Spec == Init /\ [][Next]_vars

SuccessSaved == \A r \in DOMAIN replies :
  replies[r].status = 204 => Contains(saved, replies[r].id)
SavedRetrySucceeds == \A r \in DOMAIN replies :
  Contains(saved, replies[r].id) => replies[r].status = 204
AtMostOnce == \A i, j \in DOMAIN log : log[i] = log[j] => i = j
SavedPrefix == Len(saved) <= Len(log) /\ SubSeq(log, 1, Len(saved)) = saved
SavedHistoryGrows == [][Len(saved) <= Len(saved') /\ SubSeq(saved', 1, Len(saved)) = saved]_saved
=============================================================================
