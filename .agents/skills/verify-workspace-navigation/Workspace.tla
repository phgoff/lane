---------------------------- MODULE Workspace ----------------------------
EXTENDS Naturals, Sequences
CONSTANT Historical
VARIABLES screen, mounted, page, frame, history
vars == <<screen, mounted, page, frame, history>>
Frames == {1, 2}  \* One visible frame on each of two pages; frame n belongs to page n.
Init == /\ screen = "Projects" /\ mounted = FALSE /\ page = 1 /\ frame = 0 /\ history = <<>>
Prewarm == /\ screen = "Projects" /\ ~mounted /\ mounted' = TRUE
           /\ UNCHANGED <<screen, page, frame, history>>
Open == /\ screen = "Projects" /\ screen' = "Canvas" /\ mounted' = TRUE
        /\ frame' = 0 /\ UNCHANGED <<page, history>>
Home == /\ screen # "Projects" /\ screen' = "Projects"
        /\ UNCHANGED <<mounted, page, frame, history>>
Select == /\ screen = "Canvas" /\ frame' \in Frames /\ page' = frame'
          /\ UNCHANGED <<screen, mounted, history>>
Play == /\ screen = "Canvas" /\ screen' = "Preview" /\ history' = <<>>
        /\ UNCHANGED <<page, frame, mounted>>
Follow == /\ screen = "Preview" /\ Len(history) < 2
          /\ frame' = 3 - page /\ page' = frame'
          /\ history' = Append(history, page) /\ UNCHANGED <<screen, mounted>>
Back == /\ screen = "Preview" /\ Len(history) > 0 /\ frame' = history[Len(history)]
        /\ page' = IF Historical THEN page ELSE frame'
        /\ history' = SubSeq(history, 1, Len(history)-1)
        /\ UNCHANGED <<screen, mounted>>
Exit == /\ screen = "Preview" /\ screen' = "Canvas" /\ UNCHANGED <<mounted, page, frame, history>>
Next == Prewarm \/ Open \/ Home \/ Select \/ Play \/ Follow \/ Back \/ Exit
VisibleSelection == frame = 0 \/ frame = page
HasWorkspace == screen = "Projects" \/ mounted
Spec == Init /\ [][Next]_vars
=============================================================================
