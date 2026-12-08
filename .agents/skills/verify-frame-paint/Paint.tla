------------------------------ MODULE Paint ------------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Historical
VARIABLES generation, pending, expected, presented, lastPublished, mounted
vars == <<generation, pending, expected, presented, lastPublished, mounted>>
Init == /\ generation = 0 /\ pending = {} /\ expected = 0 /\ presented = 0
        /\ lastPublished = 0 /\ mounted = TRUE
Load == /\ mounted /\ generation < 3 /\ generation' = generation + 1
        /\ pending' = pending \cup {generation'} /\ expected' = generation'
        /\ UNCHANGED <<presented, lastPublished, mounted>>
Publish == /\ mounted /\ generation < 3 /\ generation' = generation + 1
           /\ expected' = generation' /\ presented' = generation' /\ lastPublished' = generation'
           /\ UNCHANGED <<pending, mounted>>
Finish == \E ticket \in pending:
            /\ pending' = pending \ {ticket}
            /\ presented' = IF Historical THEN ticket ELSE IF ticket = generation THEN ticket ELSE presented
            /\ UNCHANGED <<generation, expected, lastPublished, mounted>>
Unmount == /\ mounted /\ mounted' = FALSE /\ generation' = generation + 1
           /\ expected' = 0 /\ presented' = 0 /\ lastPublished' = 0 /\ UNCHANGED pending
Settled == /\ (~mounted \/ generation >= 3) /\ pending = {} /\ UNCHANGED vars
Next == Load \/ Publish \/ Finish \/ Unmount \/ Settled
NoRollback == presented >= lastPublished
UnmountedIsEmpty == mounted \/ presented = 0
SettledDocument == pending = {} => presented = expected
Spec == Init /\ [][Next]_vars
=============================================================================
