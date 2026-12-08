---- MODULE Session ----
VARIABLES readingPrompt, attempt, phase, child, initialized, opened, acknowledged, stop, reuse
vars == <<readingPrompt, attempt, phase, child, initialized, opened, acknowledged, stop, reuse>>
Init == /\ readingPrompt = FALSE /\ phase = "starting" /\ child = "not installed" /\ stop = FALSE
        /\ initialized = FALSE /\ opened = FALSE /\ acknowledged = FALSE /\ reuse \in BOOLEAN
        /\ attempt \in IF reuse THEN {"cold", "warm"} ELSE {"cold"}

Install == /\ phase = "starting" /\ child = "not installed"
           /\ child' = IF stop THEN "killed" ELSE "installed"
           /\ phase' = IF stop THEN "cancelled" ELSE IF attempt = "warm" THEN "prompt" ELSE "initialize"
           /\ initialized' = (attempt = "warm") /\ opened' = (attempt = "warm")
           /\ UNCHANGED <<readingPrompt, attempt, acknowledged, stop, reuse>>
InitializeReply == /\ phase = "initialize" /\ ~stop /\ initialized' = TRUE
                   /\ phase' = "session" /\ UNCHANGED <<readingPrompt, attempt, child, opened, acknowledged, stop, reuse>>
SessionReply == /\ phase = "session" /\ ~stop /\ opened' = TRUE /\ phase' = "prompt"
                /\ UNCHANGED <<readingPrompt, attempt, child, initialized, acknowledged, stop, reuse>>
\* Unknown notifications do not advance a pending request.
ExtensionNotice == /\ phase \in {"initialize", "session", "prompt"} /\ UNCHANGED vars
BeginPromptRead == /\ phase = "prompt" /\ ~stop /\ readingPrompt' = TRUE
                   /\ UNCHANGED <<attempt, phase, child, initialized, opened, acknowledged, stop, reuse>>
PromptReply == /\ phase = "prompt" /\ readingPrompt /\ acknowledged' = TRUE
               /\ phase' \in {"completed", "cancelled"}
               /\ UNCHANGED <<readingPrompt, attempt, child, initialized, opened, stop, reuse>>
InvalidReplyOrClosedOutput ==
                /\ phase \in {"initialize", "session", "prompt"}
                /\ phase' = IF stop THEN "cancelled" ELSE "failed"
                /\ UNCHANGED <<readingPrompt, attempt, child, initialized, opened, acknowledged, stop, reuse>>

\* cancel_turn sets the flag, then takes the child lock to signal the process.
Cancel == /\ ~stop /\ child \notin {"parked", "reaped"}
          /\ stop' = TRUE /\ UNCHANGED <<readingPrompt, attempt, phase, child, initialized, opened, acknowledged, reuse>>
Kill == /\ stop /\ child = "installed" /\ child' = "killed"
        /\ UNCHANGED <<readingPrompt, attempt, phase, initialized, opened, acknowledged, stop, reuse>>
ObserveCancel == /\ stop /\ phase \in {"initialize", "session", "prompt"}
                 /\ phase' = "cancelled" /\ UNCHANGED <<readingPrompt, attempt, child, initialized, opened, acknowledged, stop, reuse>>
Dispose == /\ phase \in {"completed", "cancelled", "failed"} /\ child \in {"installed", "killed"}
           /\ child' = IF reuse /\ acknowledged /\ phase = "completed" /\ child = "installed" THEN "parked" ELSE "reaped"
           /\ UNCHANGED <<readingPrompt, attempt, phase, initialized, opened, acknowledged, stop, reuse>>
RetryCold == /\ attempt = "warm" /\ phase = "failed" /\ child = "reaped" /\ ~stop
             /\ phase' = "starting" /\ child' = "not installed" /\ attempt' = "cold"
             /\ initialized' = FALSE /\ opened' = FALSE /\ acknowledged' = FALSE
             /\ readingPrompt' = FALSE /\ UNCHANGED <<stop, reuse>>
Done == /\ ~(attempt = "warm" /\ phase = "failed" /\ ~stop) /\ child \in {"parked", "reaped"} /\ UNCHANGED vars
Next == Install \/ InitializeReply \/ SessionReply \/ ExtensionNotice \/ BeginPromptRead \/ PromptReply \/ InvalidReplyOrClosedOutput
        \/ Cancel \/ Kill \/ ObserveCancel \/ Dispose \/ RetryCold \/ Done
OrderedHandshake == opened => initialized
CompletionHasReply == phase = "completed" => (initialized /\ opened /\ acknowledged)
OnlySuccessfulChildParked == child = "parked" => (reuse /\ phase = "completed" /\ acknowledged)
====
