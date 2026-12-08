---- MODULE Catalog ----
EXTENDS Naturals
VARIABLES generation, probe, diskLock, disk, publishedNew
vars == <<generation, probe, diskLock, disk, publishedNew>>
Init == /\ generation = 1 /\ probe = [i \in 1..2 |-> "idle"]
        /\ diskLock = 0 /\ disk = 0 /\ publishedNew = FALSE
Start == /\ probe[generation] = "idle" /\ probe' = [probe EXCEPT ![generation] = "running"]
         /\ UNCHANGED <<generation, diskLock, disk, publishedNew>>
Change == /\ generation = 1 /\ generation' = 2
          /\ UNCHANGED <<probe, diskLock, disk, publishedNew>>
ProbeFailed == \E i \in 1..2 :
    /\ probe[i] = "running" /\ probe' = [probe EXCEPT ![i] = "done"]
    /\ UNCHANGED <<generation, diskLock, disk, publishedNew>>
\* Each generation can finish independently. The disk mutex spans the
\* generation check, read/modify/write and rename, but not settings changes.
Acquire == \E i \in 1..2 :
    /\ probe[i] = "running" /\ diskLock = 0
    /\ IF generation = i
       THEN /\ probe' = [probe EXCEPT ![i] = "writing"] /\ diskLock' = i
       ELSE /\ probe' = [probe EXCEPT ![i] = "done"] /\ diskLock' = 0
    /\ UNCHANGED <<generation, disk, publishedNew>>
Publish == /\ diskLock # 0 /\ disk' = diskLock
           /\ publishedNew' = (publishedNew \/ diskLock = 2)
           /\ probe' = [probe EXCEPT ![diskLock] = "done"] /\ diskLock' = 0
           /\ UNCHANGED generation
Done == /\ generation = 2 /\ probe[2] = "done" /\ probe[1] \in {"idle", "done"}
        /\ UNCHANGED vars
Next == Start \/ Change \/ ProbeFailed \/ Acquire \/ Publish \/ Done
NewestCatalogSurvives == publishedNew => disk = 2
OnlyWriterOwnsLock == \A i \in 1..2 : (probe[i] = "writing") <=> (diskLock = i)
====
