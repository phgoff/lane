----------------------------- MODULE ProjectTabs -----------------------------
EXTENDS Sequences, FiniteSets

Projects == {1, 2}
Pages == {1, 2}
VARIABLES tabs, active, page, lastPages
vars == <<tabs, active, page, lastPages>>
Opened == {tabs[index] : index \in DOMAIN tabs}

Init == /\ tabs = <<>>
        /\ active = 0
        /\ page = 0
        /\ lastPages = [project \in Projects |-> 1]

Activate(project) == /\ active' = project
                     /\ page' = lastPages[project]
                     /\ UNCHANGED lastPages

OpenFromGallery == /\ active = 0
                   /\ \E project \in Projects:
                        /\ Activate(project)
                        /\ tabs' = IF project \in Opened THEN tabs ELSE Append(tabs, project)

SwitchTab == \E project \in Opened \ {active}:
               /\ Activate(project)
               /\ UNCHANGED tabs

ShowGallery == /\ active # 0
               /\ active' = 0
               /\ page' = 0
               /\ UNCHANGED <<tabs, lastPages>>

SelectPage == /\ active # 0
              /\ page' \in Pages
              /\ lastPages' = [lastPages EXCEPT ![active] = page']
              /\ UNCHANGED <<tabs, active>>

ChangeProjectFolder == /\ tabs' = <<>>
                      /\ active' = 0
                      /\ page' = 0
                      /\ lastPages' = [project \in Projects |-> 1]

Next == OpenFromGallery \/ SwitchTab \/ ShowGallery \/ SelectPage \/ ChangeProjectFolder
Spec == Init /\ [][Next]_vars

UniqueTabs == Len(tabs) = Cardinality(Opened)
ActiveProjectHasTab == active = 0 \/ active \in Opened
ProjectPageRestored == IF active = 0 THEN page = 0 ELSE page = lastPages[active]
=============================================================================
