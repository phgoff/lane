----------------------------- MODULE CaptureQueue -----------------------------
EXTENDS Naturals
CONSTANT DropWhileBusy
Frames == {"home", "cart"}
VARIABLES requested, pending, captured
vars == <<requested, pending, captured>>
Init == /\ requested = [f \in Frames |-> 0]
        /\ pending = {} /\ captured = requested
Request(f) ==
    /\ requested[f] < 2
    /\ requested' = [requested EXCEPT ![f] = @ + 1]
    /\ pending' = IF DropWhileBusy /\ pending # {} THEN pending ELSE pending \cup {f}
    /\ UNCHANGED captured
Capture(f) ==
    /\ f \in pending
    /\ captured' = [captured EXCEPT ![f] = requested[f]]
    /\ pending' = pending \ {f}
    /\ UNCHANGED requested
Next == (\E f \in Frames : Request(f) \/ Capture(f)) \/ UNCHANGED vars
PendingOrCaptured == \A f \in Frames : f \in pending \/ captured[f] = requested[f]
==============================================================================
