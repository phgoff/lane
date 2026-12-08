------------------------------ MODULE Model ------------------------------
EXTENDS Integers
CONSTANT Historical
VARIABLES phase, slot, disk
vars == <<phase, slot, disk>>
Writers == {1, 2}
Names == 1..2
Empty == [present |-> FALSE, manifest |-> 0, asset |-> 0]
Complete(w) == [present |-> TRUE, manifest |-> w, asset |-> w]

Init == /\ phase = [w \in Writers |-> "start"]
        /\ slot = [w \in Writers |-> 1]
        /\ disk = [n \in Names |-> Empty]

\* Historical exists() and create_dir_all() were separate operations.
Choose(w) ==
    /\ Historical /\ phase[w] = "start"
    /\ IF disk[slot[w]].present
       THEN /\ slot[w] < 2 /\ slot' = [slot EXCEPT ![w] = @ + 1]
            /\ UNCHANGED phase
       ELSE /\ phase' = [phase EXCEPT ![w] = "chosen"]
            /\ UNCHANGED slot
    /\ UNCHANGED disk

Begin(w) ==
    /\ phase[w] = IF Historical THEN "chosen" ELSE "start"
    /\ phase' = [phase EXCEPT ![w] = "building"]
    /\ disk' = IF Historical THEN [disk EXCEPT ![slot[w]].present = TRUE] ELSE disk
    /\ UNCHANGED slot

\* A duplicate may copy the source manifest before or after the asset.
\* A new scaffold writes only its final manifest and takes the asset-first path.
CopyManifest(w) ==
    /\ phase[w] \in {"building", "asset"}
    /\ phase' = [phase EXCEPT ![w] = IF @ = "building" THEN "source" ELSE "filled"]
    /\ disk' = IF Historical THEN [disk EXCEPT ![slot[w]].manifest = 3] ELSE disk
    /\ UNCHANGED slot

WriteAsset(w) ==
    /\ phase[w] \in {"building", "source"}
    /\ phase' = [phase EXCEPT ![w] = IF @ = "building" THEN "asset" ELSE "filled"]
    /\ disk' = IF Historical THEN [disk EXCEPT ![slot[w]].asset = w] ELSE disk
    /\ UNCHANGED slot

Seal(w) ==
    /\ phase[w] \in {"asset", "filled"}
    /\ phase' = [phase EXCEPT ![w] = IF Historical THEN "done" ELSE "ready"]
    /\ disk' = IF Historical THEN [disk EXCEPT ![slot[w]].manifest = w] ELSE disk
    /\ UNCHANGED slot

\* One RENAME_EXCL / RENAME_NOREPLACE syscall chooses the winner.
Publish(w) ==
    /\ ~Historical /\ phase[w] = "ready"
    /\ IF disk[slot[w]].present
       THEN /\ slot[w] < 2 /\ slot' = [slot EXCEPT ![w] = @ + 1]
            /\ UNCHANGED <<phase, disk>>
       ELSE /\ disk' = [disk EXCEPT ![slot[w]] = Complete(w)]
            /\ phase' = [phase EXCEPT ![w] = "done"]
            /\ UNCHANGED slot

Fail(w) ==
    /\ phase[w] \notin {"done", "failed"}
    /\ phase' = [phase EXCEPT ![w] = "failed"]
    /\ UNCHANGED <<slot, disk>>

Finished == \A w \in Writers : phase[w] \in {"done", "failed"}
Quiescent == Finished /\ UNCHANGED vars
Next == (\E w \in Writers : Choose(w) \/ Begin(w) \/ CopyManifest(w) \/ WriteAsset(w)
                            \/ Seal(w) \/ Publish(w) \/ Fail(w))
        \/ Quiescent
Spec == Init /\ [][Next]_vars

ListedProjectsAreComplete ==
    \A n \in Names : disk[n].manifest # 0 => \E w \in Writers : disk[n] = Complete(w)
AcknowledgedProjectsKeepTheirFiles ==
    \A w \in Writers : phase[w] = "done" => disk[slot[w]] = Complete(w)
FailedBuildsLeaveNoDestination ==
    Finished => \A n \in Names : disk[n].present =>
        \E w \in Writers : phase[w] = "done" /\ slot[w] = n
=============================================================================
