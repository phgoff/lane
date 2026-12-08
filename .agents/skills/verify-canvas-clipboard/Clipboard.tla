---------------------------- MODULE Clipboard ----------------------------
EXTENDS Naturals
CONSTANT Historical
VARIABLES kind, source, stored, original, dest, locked, pasted, expected
vars == <<kind,source,stored,original,dest,locked,pasted,expected>>
Projects == {"A","B"}
Init == /\ kind = "empty" /\ source = "A" /\ stored = 0 /\ original = 1
        /\ dest = "A" /\ locked = FALSE /\ pasted = 0 /\ expected = 0
Copy == /\ kind' \in {"frame","element"} /\ source' = dest /\ stored' = original
        /\ expected' = original /\ pasted' = 0
        /\ UNCHANGED <<original,dest,locked>>
EditSource == /\ original' = 3-original
              /\ stored' = (IF Historical /\ kind # "empty" THEN original' ELSE stored)
              /\ UNCHANGED <<kind,source,dest,locked,pasted,expected>>
Target == /\ dest' \in Projects /\ locked' \in BOOLEAN
          /\ pasted' = 0 /\ UNCHANGED <<kind,source,stored,original,expected>>
Paste == /\ kind # "empty" /\ pasted = 0
         /\ pasted' = (IF kind = "frame" \/ (dest = source /\ ~locked) THEN stored ELSE 0)
         /\ UNCHANGED <<kind,source,stored,original,dest,locked,expected>>
Next == Copy \/ EditSource \/ Target \/ Paste
CopyIsSnapshot == pasted = 0 \/ pasted = expected
ElementTarget == kind # "element" \/ pasted = 0 \/ (source = dest /\ ~locked)
Spec == Init /\ [][Next]_vars
=============================================================================
