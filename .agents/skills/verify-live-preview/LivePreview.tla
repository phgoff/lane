--------------------------- MODULE LivePreview ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Historical

(*
  Models LivePreviewOverlay.tsx visibility, race/frame target switching,
  cached snapshot cover layering, async didLoad paint completion, and
  120Hz gesture isolation (zero Yoga layout commits during active pan/zoom).
*)

VARIABLES
  visible,
  target,
  mountedWebViews,
  paintedTarget,
  pendingLoads,
  coverShown,
  gestureActive,
  layoutMutatedInGesture

vars == <<visible, target, mountedWebViews, paintedTarget, pendingLoads,
          coverShown, gestureActive, layoutMutatedInGesture>>

Targets == {1, 2}

Init ==
  /\ visible = FALSE
  /\ target = 0
  /\ mountedWebViews = 0
  /\ paintedTarget = 0
  /\ pendingLoads = {}
  /\ coverShown = FALSE
  /\ gestureActive = FALSE
  /\ layoutMutatedInGesture = FALSE

OpenFrame ==
  /\ ~visible
  /\ visible' = TRUE
  /\ target' = 1
  /\ mountedWebViews' = 1
  /\ paintedTarget' = 0
  /\ pendingLoads' = {1}
  /\ coverShown' = TRUE
  /\ UNCHANGED <<gestureActive, layoutMutatedInGesture>>

OpenRace ==
  /\ ~visible
  /\ visible' = TRUE
  /\ target' = 2
  /\ mountedWebViews' = 1
  /\ paintedTarget' = 0
  /\ pendingLoads' = {2}
  /\ coverShown' = IF Historical THEN FALSE ELSE TRUE
  /\ UNCHANGED <<gestureActive, layoutMutatedInGesture>>

SwitchToRace ==
  /\ visible /\ target = 1
  /\ target' = 2
  /\ paintedTarget' = 0
  /\ pendingLoads' = pendingLoads \cup {2}
  /\ coverShown' = IF Historical THEN FALSE ELSE TRUE
  /\ UNCHANGED <<visible, mountedWebViews, gestureActive, layoutMutatedInGesture>>

SwitchToFrame ==
  /\ visible /\ target = 2
  /\ target' = 1
  /\ paintedTarget' = 0
  /\ pendingLoads' = pendingLoads \cup {1}
  /\ coverShown' = TRUE
  /\ UNCHANGED <<visible, mountedWebViews, gestureActive, layoutMutatedInGesture>>

FinishLoad ==
  \E t \in pendingLoads:
    /\ pendingLoads' = pendingLoads \ {t}
    /\ IF visible /\ t = target
         THEN /\ paintedTarget' = t
              /\ coverShown' = FALSE
         ELSE UNCHANGED <<paintedTarget, coverShown>>
    /\ UNCHANGED <<visible, target, mountedWebViews, gestureActive, layoutMutatedInGesture>>

StartGesture ==
  /\ visible /\ ~gestureActive
  /\ gestureActive' = TRUE
  /\ UNCHANGED <<visible, target, mountedWebViews, paintedTarget, pendingLoads, coverShown, layoutMutatedInGesture>>

GestureTick ==
  /\ visible /\ gestureActive
  /\ layoutMutatedInGesture' = IF Historical THEN TRUE ELSE FALSE
  /\ UNCHANGED <<visible, target, mountedWebViews, paintedTarget, pendingLoads, coverShown, gestureActive>>

SettleGesture ==
  /\ visible /\ gestureActive
  /\ gestureActive' = FALSE
  /\ UNCHANGED <<visible, target, mountedWebViews, paintedTarget, pendingLoads, coverShown, layoutMutatedInGesture>>

ClosePreview ==
  /\ visible
  /\ visible' = FALSE
  /\ target' = 0
  /\ mountedWebViews' = 0
  /\ paintedTarget' = 0
  /\ coverShown' = FALSE
  /\ gestureActive' = FALSE
  /\ UNCHANGED <<pendingLoads, layoutMutatedInGesture>>

Next ==
  \/ OpenFrame
  \/ OpenRace
  \/ SwitchToRace
  \/ SwitchToFrame
  \/ FinishLoad
  \/ StartGesture
  \/ GestureTick
  \/ SettleGesture
  \/ ClosePreview

NoWhiteFlashWhenCached ==
  (visible /\ target /= 0) => (paintedTarget = target \/ coverShown)

NoStaleTargetReveal ==
  visible => (paintedTarget = 0 \/ paintedTarget = target)

HiddenDropsWebViews ==
  ~visible => (mountedWebViews = 0 /\ ~gestureActive)

ZeroLayoutDuringGesture ==
  ~layoutMutatedInGesture

Spec == Init /\ [][Next]_vars
=============================================================================
