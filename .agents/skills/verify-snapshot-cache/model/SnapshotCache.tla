---------------------------- MODULE SnapshotCache ----------------------------
EXTENDS Naturals
CONSTANT LateCallback, DuplicateOverwrite, SkipFreshnessCheck, LegacyFallback
VARIABLES revision, capture, cached, reply, storedAt, served
vars == <<revision, capture, cached, reply, storedAt, served>>
Init ==
    /\ revision = 0 /\ capture = "waiting"
    /\ cached = "missing" /\ reply = FALSE /\ storedAt = "never" /\ served = "none"

EditFrame ==
    /\ revision = 0 /\ revision' = 1
    /\ UNCHANGED <<capture, cached, reply, storedAt, served>>

CompletePixels ==
    /\ capture = "waiting"
    /\ capture' = "finished" /\ reply' = TRUE
    /\ UNCHANGED <<revision, cached, storedAt, served>>

Timeout ==
    /\ capture = "waiting"
    /\ capture' = "timed-out"
    /\ UNCHANGED <<revision, cached, reply, storedAt, served>>

LatePixels ==
    /\ capture = "timed-out"
    /\ reply' = LateCallback
    /\ UNCHANGED <<revision, capture, cached, storedAt, served>>

Store ==
    /\ capture = "finished" /\ (revision = 0 \/ SkipFreshnessCheck) /\ cached = "missing"
    /\ cached' = "original pixels" /\ storedAt' = revision
    /\ UNCHANGED <<revision, capture, reply, served>>

DuplicateStore ==
    /\ cached # "missing"
    /\ cached' = IF DuplicateOverwrite THEN "other pixels" ELSE cached
    /\ UNCHANGED <<revision, capture, reply, storedAt, served>>

LookupWarmCache ==
    /\ cached # "missing"
    /\ served' = IF LegacyFallback THEN "fallback" ELSE "canvas"
    /\ UNCHANGED <<revision, capture, cached, reply, storedAt>>

Idle == UNCHANGED vars
Next == EditFrame \/ CompletePixels \/ Timeout \/ LatePixels \/ Store \/ DuplicateStore \/ LookupWarmCache \/ Idle
TimeoutHasNoCallback == capture = "timed-out" => ~reply
FirstPixelsStay == cached \in {"missing", "original pixels"}
FreshWhenStored == cached # "missing" => storedAt = 0
PreferNativePixels == served # "fallback"
=============================================================================
