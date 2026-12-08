---- MODULE SharedSystem ----
EXTENDS Naturals

CONSTANT RecognizeSafeVariables
VARIABLES owner, kit, tokens, auditCase, report

vars == <<owner, kit, tokens, auditCase, report>>
AuditCases == {"iOS env", "iOS shared variables", "iOS unhandled", "desktop",
               "missing token link", "invalid tokens", "low contrast"}
ActiveDerive == tokens.phase \in {"staged", "CSS published"}
MayEdit == owner # "agent"
AuditCanRun == ~ActiveDerive /\ tokens.phase # "recovery files"

Init ==
    /\ owner \in {"idle", "user", "agent"}
    /\ kit = [copies |-> 0, pending |-> FALSE]
    /\ tokens = [phase |-> "original", css |-> "original", json |-> "original"]
    /\ auditCase \in AuditCases
    /\ report = [finding |-> "pending", passed |-> FALSE]

AgentStarts ==
    /\ owner = "idle" /\ ~ActiveDerive
    /\ owner' = "agent"
    /\ UNCHANGED <<kit, tokens, auditCase, report>>

AgentEnds ==
    /\ owner = "agent"
    /\ owner' = "idle"
    /\ UNCHANGED <<kit, tokens, auditCase, report>>

BeginKitInstall ==
    /\ MayEdit /\ ~ActiveDerive /\ ~kit.pending
    /\ kit' = [kit EXCEPT !.pending = TRUE]
    /\ UNCHANGED <<owner, tokens, auditCase, report>>

PublishKit ==
    /\ kit.pending /\ ~ActiveDerive
    /\ kit' = [copies |-> 1, pending |-> FALSE]
    /\ UNCHANGED <<owner, tokens, auditCase, report>>

BeginDerive ==
    /\ MayEdit /\ tokens.phase = "original"
    /\ tokens' = [tokens EXCEPT !.phase = "staged"]
    /\ UNCHANGED <<owner, kit, auditCase, report>>

PublishCss ==
    /\ tokens.phase = "staged"
    /\ tokens' = [tokens EXCEPT !.phase = "CSS published", !.css = "derived"]
    /\ UNCHANGED <<owner, kit, auditCase, report>>

PublishJson ==
    /\ tokens.phase = "CSS published"
    /\ tokens' = [tokens EXCEPT !.phase = "derived", !.json = "derived"]
    /\ UNCHANGED <<owner, kit, auditCase, report>>

FailAndRestore ==
    /\ ActiveDerive
    /\ tokens' = [phase |-> "rejected", css |-> "original", json |-> "original"]
    /\ UNCHANGED <<owner, kit, auditCase, report>>

RollbackFails ==
    /\ tokens.phase = "CSS published"
    /\ tokens' = [tokens EXCEPT !.phase = "recovery files"]
    /\ UNCHANGED <<owner, kit, auditCase, report>>

AuditFinding ==
    CASE auditCase = "invalid tokens" -> "contract.invalid-tokens"
      [] auditCase = "missing token link" -> "contract.missing-stylesheets"
      [] auditCase = "low contrast" -> "optical.low-contrast error"
      [] kit.copies = 0 /\
         (auditCase = "iOS unhandled" \/
          (auditCase = "iOS shared variables" /\ ~RecognizeSafeVariables)) -> "contract.safe-area"
      [] OTHER -> "none"

RunAudit ==
    /\ AuditCanRun
    /\ report' = [finding |-> AuditFinding, passed |-> AuditFinding \in {"none", "contract.safe-area"}]
    /\ UNCHANGED <<owner, kit, tokens, auditCase>>

Wait == UNCHANGED vars

Next ==
    AgentStarts \/ AgentEnds \/ BeginKitInstall \/ PublishKit
    \/ BeginDerive \/ PublishCss \/ PublishJson \/ FailAndRestore \/ RollbackFails
    \/ RunAudit \/ Wait

OneCopyOfInstalledKit == kit.copies \in 0..1

AgentOwnershipExcludesDerive == ActiveDerive => owner # "agent"

TerminalTokenPair ==
    /\ (tokens.phase = "derived" => tokens.css = "derived" /\ tokens.json = "derived")
    /\ (tokens.phase = "rejected" => tokens.css = "original" /\ tokens.json = "original")
    /\ (tokens.phase = "recovery files" => tokens.css = "derived" /\ tokens.json = "original")

AuditHonorsSharedSafeAreaVariables ==
    auditCase = "iOS shared variables" => report.finding # "contract.safe-area"

PassMeansNoErrors ==
    report.finding # "pending" => (report.passed = (report.finding \in {"none", "contract.safe-area"}))
====
