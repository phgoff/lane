------------------------------ MODULE RaceHistory ------------------------------
EXTENDS Naturals
CONSTANT LegacyAssets, LegacyLog, LegacyRunning
VARIABLES run, history, html, asset, winner, log
vars == <<run, history, html, asset, winner, log>>
Init ==
    /\ run = "ready" /\ history = "none"
    /\ html = "base" /\ asset = "base" /\ winner = "none" /\ log = 1

StartCandidates ==
    /\ run = "ready" /\ history = "none"
    /\ run' = "running"
    /\ UNCHANGED <<history, html, asset, winner, log>>

FirstCandidateFinishes ==
    /\ run = "running" /\ winner = "none"
    /\ run' = "one-finished"
    /\ UNCHANGED <<history, html, asset, winner, log>>

FinishCandidates ==
    /\ run = "one-finished" /\ winner = "none"
    /\ run' = "completed"
    /\ UNCHANGED <<history, html, asset, winner, log>>

SaveDuringRace ==
    /\ log = 1 /\ history = "none"
    /\ log' = 2
    /\ UNCHANGED <<run, history, html, asset, winner>>

Promote ==
    /\ history = "none" /\ log = 2
    /\ (run \in {"ready", "completed"} \/ (LegacyRunning /\ run = "one-finished"))
    /\ html' = "candidate" /\ asset' = "candidate" /\ winner' = "candidate"
    /\ log' = IF LegacyLog THEN 1 ELSE 3
    /\ history' = "undo"
    /\ UNCHANGED run

Undo ==
    /\ history = "undo"
    /\ html' = "base"
    /\ asset' = IF LegacyAssets THEN asset ELSE "base"
    /\ winner' = "none"
    /\ history' = "redo"
    /\ UNCHANGED <<run, log>>

Redo ==
    /\ history = "redo"
    /\ html' = "candidate" /\ asset' = "candidate"
    /\ winner' = IF run = "discarded" THEN "none" ELSE "candidate"
    /\ history' = "undo"
    /\ UNCHANGED <<run, log>>

Discard ==
    /\ run # "discarded"
    /\ run' = "discarded" /\ winner' = "none"
    /\ UNCHANGED <<history, html, asset, log>>

Idle == UNCHANGED vars
Next == StartCandidates \/ FirstCandidateFinishes \/ FinishCandidates \/ SaveDuringRace \/ Promote \/ Undo \/ Redo \/ Discard \/ Idle
WholeProject == asset = html
AppendOnlyLog == history = "none" \/ log = 3
WorkersSettleFirst == run \in {"running", "one-finished"} => history = "none"
WinnerMatchesWorkspace == run # "discarded" => (winner = "candidate" <=> html = "candidate")
DiscardStaysDiscarded == run = "discarded" => winner = "none"
=============================================================================
