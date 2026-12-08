---------------------------- MODULE Gesture ----------------------------
EXTENDS Integers
CONSTANT Historical
VARIABLES owner, phase, delta, docX, origin, pan, zoom, agentBusy
vars == <<owner, phase, delta, docX, origin, pan, zoom, agentBusy>>
EditTargets == {"frame", "element", "reference", "resize"}
ViewTargets == {"marquee", "hand"}
Init == /\ owner = "none" /\ phase = "idle" /\ delta = 0 /\ docX = 0
        /\ origin = 0 /\ pan = 0 /\ zoom \in {1, 2} /\ agentBusy = FALSE
Press == /\ phase = "idle" /\ phase' = "pressed"
         /\ owner' \in (IF agentBusy THEN ViewTargets ELSE EditTargets \cup ViewTargets)
         /\ UNCHANGED <<delta, docX, origin, pan, zoom, agentBusy>>
Move == /\ phase \in {"pressed","dragging"} /\ phase' = "dragging" /\ delta' \in {-1,1}
        /\ UNCHANGED <<owner, docX, origin, pan, zoom, agentBusy>>
Finish == /\ phase # "idle" /\ owner' = "none" /\ phase' = "idle" /\ delta' = 0
          /\ docX' = IF owner = "frame" /\ phase = "dragging" THEN delta ELSE docX
          /\ origin' = IF docX' < origin THEN docX' ELSE origin
          /\ pan' = IF Historical THEN pan ELSE pan + (origin' - origin) * zoom
          /\ UNCHANGED <<zoom, agentBusy>>
StartTurn == /\ ~agentBusy /\ agentBusy' = TRUE
             /\ IF owner \in EditTargets
                THEN /\ owner' = "none" /\ phase' = "idle" /\ delta' = 0
                ELSE UNCHANGED <<owner, phase, delta>>
             /\ UNCHANGED <<docX, origin, pan, zoom>>
EndTurn == /\ agentBusy /\ agentBusy' = FALSE /\ UNCHANGED <<owner, phase, delta, docX, origin, pan, zoom>>
Next == Press \/ Move \/ Finish \/ StartTurn \/ EndTurn
IdleClearsDrag == (phase = "idle") <=> (owner = "none" /\ delta = 0)
StationaryNeighbour == pan + (2-origin)*zoom = 2*zoom
BusyCanvasHasNoEditDrag == agentBusy => owner \notin EditTargets
Spec == Init /\ [][Next]_vars
=============================================================================
