---- MODULE ChatQueue ----
EXTENDS Naturals, Sequences
\* One busy project. The first follow-up can steer. A second explicitly queued
\* message can arrive while the adapter is deciding whether to inject the first.
VARIABLES chat, owner, first, second, queue, originalRunning, started, deliveredChat
vars == <<chat, owner, first, second, queue, originalRunning, started, deliveredChat>>
Init == /\ chat = "original" /\ owner = "none" /\ originalRunning = TRUE
        /\ deliveredChat = "none" /\ first = "draft" /\ second = "draft" /\ queue = <<>> /\ started = <<>>

SwitchChat == /\ chat' = IF chat = "original" THEN "other" ELSE "original"
              /\ UNCHANGED <<owner, first, second, queue, originalRunning, started, deliveredChat>>
CanSteer == chat = "original"
Button == IF CanSteer THEN "send" ELSE "queue"

Submit == /\ originalRunning /\ first = "draft" /\ owner' = chat
          /\ \/ /\ CanSteer /\ first' = "offered" /\ queue' = queue
             \/ /\ first' = "queued" /\ queue' = Append(queue, 1)
          /\ UNCHANGED <<chat, second, originalRunning, started, deliveredChat>>
QueueSecond == /\ originalRunning /\ first # "draft" /\ second = "draft"
               /\ second' = "queued" /\ queue' = Append(queue, 2)
               /\ UNCHANGED <<chat, owner, first, originalRunning, started, deliveredChat>>
Inject == /\ originalRunning /\ first = "offered" /\ first' = "injected"
          /\ deliveredChat' = "original"
          /\ UNCHANGED <<chat, owner, second, queue, originalRunning, started>>
Defer == /\ originalRunning /\ first = "offered" /\ first' = "queued"
         /\ queue' = <<1>> \o queue
         /\ UNCHANGED <<chat, owner, second, originalRunning, started, deliveredChat>>

\* Terminal poll clears unacknowledged steering, then starts the queue head
\* within the same synchronous JS batch. Every queued session still exists.
Finish ==
    /\ originalRunning /\ originalRunning' = FALSE
    /\ first' = IF first = "offered" THEN "unconfirmed" ELSE first
    /\ deliveredChat' = IF queue # <<>> /\ Head(queue) = 1 THEN owner ELSE deliveredChat
    /\ started' = IF queue = <<>> THEN <<>> ELSE <<Head(queue)>>
    /\ queue' = IF queue = <<>> THEN <<>> ELSE Tail(queue)
    /\ UNCHANGED <<chat, owner, second>>
FinishQueued == /\ ~originalRunning /\ queue # <<>>
                /\ deliveredChat' = IF Head(queue) = 1 THEN owner ELSE deliveredChat
                /\ started' = Append(started, Head(queue)) /\ queue' = Tail(queue)
                /\ UNCHANGED <<chat, owner, first, second, originalRunning>>
Next == SwitchChat \/ Submit \/ QueueSecond \/ Inject \/ Defer \/ Finish \/ FinishQueued
ComposerShowsQueue == (originalRunning /\ chat = "other") => Button = "queue"
SteerStaysInChat == first \in {"offered", "injected", "unconfirmed"} => owner = "original"
DeliveredToOwner == deliveredChat # "none" => deliveredChat = owner
Ordered == ~(started = <<2, 1>>) /\ ~(queue = <<2, 1>>)
NoDuplicate == Len(started) <= 2 /\ (Len(started) = 2 => started[1] # started[2])
====
