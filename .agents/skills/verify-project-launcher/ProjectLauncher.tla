---- MODULE ProjectLauncher ----
EXTENDS Naturals, FiniteSets
CONSTANT ReuseBrowserSlug, PublishFailedCreate
VARIABLES host, screen, disk, session, saved, attempts, last
vars == <<host, screen, disk, session, saved, attempts, last>>

Init == /\ host \in {"macOS", "web"}
        /\ screen = "launcher" /\ disk = {} /\ session = {}
        /\ saved = 0 /\ attempts = 0 /\ last = "none"

OpenCreate == /\ screen = "launcher" /\ attempts < 2
              /\ screen' = "form" /\ last' = "none"
              /\ UNCHANGED <<host, disk, session, saved, attempts>>

\* Each set represents slots allocated to projects with the same requested name.
\* Slot 0 (the built-in starter or an existing disk project) is outside these sets.
Publish(backend, destination) ==
    /\ attempts < 2
    /\ disk' = IF backend = "disk" THEN disk \cup {saved + 1} ELSE disk
    /\ session' = IF backend = "session"
                   THEN session \cup {IF ReuseBrowserSlug /\ screen = "form" THEN 1 ELSE saved + 1}
                   ELSE session
    /\ saved' = saved + 1 /\ attempts' = attempts + 1
    /\ last' = "saved" /\ screen' = destination /\ UNCHANGED host

Create == /\ screen = "form"
          /\ Publish(IF host = "web" THEN "session" ELSE "disk", "workspace")
DuplicateSample == /\ screen = "launcher" /\ Publish("session", "launcher")
DuplicateDisk == /\ screen = "launcher" /\ host = "macOS" /\ Publish("disk", "launcher")
DiskFails == /\ host = "macOS" /\ attempts < 2 /\ screen \in {"launcher", "form"}
             /\ attempts' = attempts + 1 /\ last' = "failed"
             /\ screen' = IF PublishFailedCreate /\ screen = "form" THEN "workspace" ELSE screen
             /\ UNCHANGED <<host, disk, session, saved>>
Return == /\ screen \in {"form", "workspace"}
          /\ screen' = "launcher" /\ last' = "none"
          /\ UNCHANGED <<host, disk, session, saved, attempts>>
Done == /\ attempts = 2 /\ UNCHANGED vars
Next == OpenCreate \/ Create \/ DuplicateSample \/ DuplicateDisk \/ DiskFails \/ Return \/ Done

UniqueProjects == Cardinality(disk \cup session) = saved
FailedWriteStaysInLauncher == last = "failed" => screen \in {"launcher", "form"}
BrowserOnlyUsesSession == host = "web" => disk = {}
====
