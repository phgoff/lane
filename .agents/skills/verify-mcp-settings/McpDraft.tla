---- MODULE McpDraft ----
EXTENDS Naturals
VARIABLES dialog, draft, saved, testing, phase, protocol, ready, connected
vars == <<dialog, draft, saved, testing, phase, protocol, ready, connected>>
\* Revisions 1 and 2 identify successive edits of the same valid unsaved entry.
Init == /\ dialog = "open" /\ draft = 1 /\ saved = 0 /\ testing = 0 /\ phase = "idle"
        /\ protocol = FALSE /\ ready = FALSE /\ connected = 0
Edit == /\ dialog = "open" /\ draft = 1 /\ draft' = 2 /\ connected' = 0
        /\ UNCHANGED <<dialog, saved, testing, phase, protocol, ready>>
Save == /\ dialog = "open" /\ dialog' = "saved" /\ saved' = draft
        /\ UNCHANGED <<draft, testing, phase, protocol, ready, connected>>
Cancel == /\ dialog = "open" /\ dialog' = "cancelled"
          /\ UNCHANGED <<draft, saved, testing, phase, protocol, ready, connected>>
Closed == /\ dialog # "open" /\ UNCHANGED vars
Test == /\ dialog = "open" /\ phase \in {"idle", "done"} /\ testing' = draft /\ phase' = "initialize"
        /\ protocol' = FALSE /\ ready' = FALSE /\ UNCHANGED <<dialog, draft, saved, connected>>
Initialize ==
    /\ phase = "initialize"
    /\ \/ /\ protocol' = TRUE /\ phase' \in {"notify with tools", "notify without tools"}
       \/ /\ protocol' = FALSE /\ phase' = "error"
    /\ UNCHANGED <<dialog, draft, saved, testing, ready, connected>>
Notify == /\ phase \in {"notify with tools", "notify without tools"}
          /\ phase' = IF phase = "notify with tools" THEN "list" ELSE "success"
          /\ ready' = TRUE /\ UNCHANGED <<dialog, draft, saved, testing, protocol, connected>>
List == /\ phase = "list" /\ phase' \in {"list", "success", "error"}
        /\ UNCHANGED <<dialog, draft, saved, testing, protocol, ready, connected>>
Publish == /\ phase \in {"success", "error"} /\ phase' = "done"
           /\ connected' = IF testing # draft THEN connected ELSE IF phase = "success" THEN testing ELSE 0
           /\ UNCHANGED <<dialog, draft, saved, testing, protocol, ready>>
SavedOnlyOnSave == IF dialog = "saved" THEN saved = draft ELSE saved = 0
Next == Cancel \/ Closed \/ Edit \/ Save \/ Test \/ Initialize \/ Notify \/ List \/ Publish
TestedCurrentDraft == connected # 0 => connected = draft
InitializedBeforeSuccess == phase \in {"list", "success"} => (protocol /\ ready)
====
