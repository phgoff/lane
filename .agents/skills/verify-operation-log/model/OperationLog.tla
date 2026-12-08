---------------------------- MODULE OperationLog ----------------------------
EXTENDS Naturals, Sequences
CONSTANT LegacyTail, SkipWriterLock
VARIABLES records, torn, seen, pending
writers == {"first", "second"}
vars == <<records, torn, seen, pending>>
Init ==
    /\ records = <<>> /\ torn = FALSE /\ seen = <<>>
    /\ pending = [writer \in writers |-> 0]

PrepareAppend ==
    /\ Len(records) < 2
    /\ SkipWriterLock \/ \A w \in writers : pending[w] = 0
    /\ \E w \in writers :
        /\ pending[w] = 0
        /\ pending' = [pending EXCEPT ![w] = Len(records) + 1]
    /\ torn' = FALSE
    /\ UNCHANGED <<records, seen>>

AppendRecord ==
    /\ Len(records) < 2
    /\ \E w \in writers :
        /\ pending[w] # 0
        /\ records' = Append(records, pending[w])
        /\ pending' = [pending EXCEPT ![w] = 0]
    /\ UNCHANGED <<torn, seen>>

TearWrite ==
    /\ \E w \in writers :
        /\ pending[w] # 0
        /\ pending' = [pending EXCEPT ![w] = 0]
    /\ torn' = TRUE
    /\ UNCHANGED <<records, seen>>

ReadLast ==
    /\ \A w \in writers : pending[w] = 0
    /\ seen' = IF LegacyTail /\ torn THEN <<0>>
               ELSE IF Len(records) = 0 THEN <<>>
               ELSE <<records[Len(records)]>>
    /\ UNCHANGED <<records, torn, pending>>

Recover ==
    /\ torn /\ \A w \in writers : pending[w] = 0
    /\ torn' = FALSE
    /\ UNCHANGED <<records, seen, pending>>

Idle == UNCHANGED vars
Next == PrepareAppend \/ AppendRecord \/ TearWrite \/ ReadLast \/ Recover \/ Idle
Contiguous == \A i \in 1..Len(records) : records[i] = i
OnlyCommitted == \A i \in 1..Len(seen) : seen[i] \in 1..Len(records)
=============================================================================
