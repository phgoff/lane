-------------------------- MODULE ReviewPersistence --------------------------
EXTENDS FiniteSets
CONSTANT LegacyCopyFirst, LegacyUnlock
VARIABLES comment, replies, asset, index, drafts, acknowledged
vars == <<comment, replies, asset, index, drafts, acknowledged>>
Init ==
    /\ comment = "missing" /\ replies = {} /\ asset = FALSE /\ index = "discovery"
    /\ drafts = {} /\ acknowledged = {}

PinComment ==
    /\ comment = "missing"
    /\ comment' \in {"page", "frame"}
    /\ UNCHANGED <<replies, asset, index, drafts, acknowledged>>

BeginReply ==
    /\ comment # "missing"
    /\ (LegacyUnlock \/ drafts = {})
    /\ \E id \in {"a", "b"} \ acknowledged :
        /\ ~\E d \in drafts : d.id = id
        /\ drafts' = drafts \cup {[id |-> id, earlier |-> replies]}
    /\ UNCHANGED <<comment, replies, asset, index, acknowledged>>

SaveReply ==
    /\ \E draft \in drafts :
        /\ replies' = draft.earlier \cup {draft.id}
        /\ acknowledged' = acknowledged \cup {draft.id}
        /\ drafts' = drafts \ {draft}
    /\ UNCHANGED <<comment, asset, index>>

DeleteThread ==
    /\ comment # "missing" /\ drafts = {}
    /\ comment' = "missing" /\ replies' = {} /\ acknowledged' = {}
    /\ UNCHANGED <<asset, index, drafts>>

Import ==
    /\ ~asset /\ index \in {"discovery", "empty"}
    /\ asset' = TRUE /\ index' = "page-reference"
    /\ UNCHANGED <<comment, replies, drafts, acknowledged>>

ImportFails ==
    /\ ~asset /\ index = "discovery"
    /\ asset' = LegacyCopyFirst
    /\ UNCHANGED <<comment, replies, index, drafts, acknowledged>>

RemoveReference ==
    /\ index = "page-reference"
    /\ index' = "empty"
    /\ UNCHANGED <<comment, replies, asset, drafts, acknowledged>>

Idle == UNCHANGED vars
Next == PinComment \/ BeginReply \/ SaveReply \/ DeleteThread \/ Import \/ ImportFails \/ RemoveReference \/ Idle
NoDetachedReplies == comment = "missing" => replies = {}
NoPhantomImport == index = "discovery" => ~asset
ReferenceHasImage == index = "page-reference" => asset
AcknowledgedRepliesPersist == replies = acknowledged
=============================================================================
