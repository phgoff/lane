----------------------------- MODULE FrameFiles -----------------------------
EXTENDS Naturals
CONSTANT LegacyFlatScan
VARIABLES html, direct, listed, export
vars == <<html, direct, listed, export>>
Init ==
    /\ html = "original" /\ direct = "original"
    /\ listed = IF LegacyFlatScan THEN "missing" ELSE "original"
    /\ export = "missing"

SaveNestedFrame ==
    /\ html = "original"
    /\ html' = "edited" /\ direct' = "edited"
    /\ listed' = IF LegacyFlatScan THEN "missing" ELSE "edited"
    /\ UNCHANGED export

SaveFails == UNCHANGED vars

ExportStandalone ==
    /\ export' = html
    /\ UNCHANGED <<html, direct, listed>>

ExportFails == UNCHANGED vars
Next == SaveNestedFrame \/ SaveFails \/ ExportStandalone \/ ExportFails
NestedFrameRevision == listed # "missing" /\ listed = direct
ExportDoesNotEditFrame == html = direct
=============================================================================
