---- MODULE Approval ----
EXTENDS Naturals
VARIABLES choiceAtCancel, permission, question, decision, firstChoice, cancelled, ended
vars == <<choiceAtCancel, permission, question, decision, firstChoice, cancelled, ended>>
Init == /\ choiceAtCancel = "none" /\ permission = "absent" /\ question = "absent"
        /\ decision = "none" /\ firstChoice = "none" /\ cancelled = FALSE /\ ended = FALSE
RegisterPermission ==
    /\ ~ended /\ ~cancelled /\ question = "absent" /\ permission = "absent"
    /\ permission' = "pending"
    /\ UNCHANGED <<choiceAtCancel, question, decision, firstChoice, cancelled, ended>>
Ask == /\ ~ended /\ ~cancelled /\ question = "absent" /\ question' = "pending"
       /\ UNCHANGED <<choiceAtCancel, permission, decision, firstChoice, cancelled, ended>>
Choose == /\ ~cancelled /\ permission = "pending" /\ decision = "none"
          /\ decision' \in {"deny", "allow"}
          /\ firstChoice' = IF firstChoice = "none" THEN decision' ELSE firstChoice
          /\ UNCHANGED <<choiceAtCancel, permission, question, cancelled, ended>>
Answer == /\ ~cancelled /\ question = "pending" /\ question' = "answered"
          /\ UNCHANGED <<choiceAtCancel, permission, decision, firstChoice, cancelled, ended>>
RemovePermission ==
    /\ permission = "pending" /\ (decision # "none" \/ cancelled)
    /\ permission' = "closed"
    /\ UNCHANGED <<choiceAtCancel, question, decision, firstChoice, cancelled, ended>>
CloseQuestion ==
    /\ question \in {"pending", "answered"} /\ (question = "answered" \/ cancelled)
    /\ question' = "closed"
    /\ UNCHANGED <<choiceAtCancel, permission, decision, firstChoice, cancelled, ended>>
Cancel == /\ ~ended /\ ~cancelled /\ cancelled' = TRUE /\ choiceAtCancel' = decision
          /\ UNCHANGED <<permission, question, decision, firstChoice, ended>>
Finish == /\ permission # "pending" /\ question \notin {"pending", "answered"}
          /\ ended' = TRUE /\ UNCHANGED <<choiceAtCancel, permission, question, decision, firstChoice, cancelled>>
Next == RegisterPermission \/ Ask \/ Choose \/ Answer \/ RemovePermission \/ CloseQuestion \/ Cancel \/ Finish

Visible == IF ended THEN "finished" ELSE IF question \in {"pending", "answered"}
           THEN "question" ELSE IF permission = "pending" THEN "permission" ELSE "running"
FirstDecisionStands == decision = firstChoice
PendingPermissionVisible == (permission = "pending" /\ question \notin {"pending", "answered"}) => Visible = "permission"
NoDecisionAfterCancel == cancelled => decision = choiceAtCancel
QuestionVisible == question \in {"pending", "answered"} => Visible = "question"
====
