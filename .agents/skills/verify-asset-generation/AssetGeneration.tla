---- MODULE AssetGeneration ----
EXTENDS TLC

CONSTANTS LegacyGeminiOnly, KeyOnlyReadiness
VARIABLES settings, override, authorized, validRequest, previous, phase, route, disk

vars == <<settings, override, authorized, validRequest, previous, phase, route, disk>>
Providers == {"none", "xai", "fal", "gemini"}
Before == {"absent", "previous PNG"}
Routes == {"xai", "fal", "predict", "generateContent"}
Settings ==
    [provider : Providers, xaiKey : BOOLEAN, falKey : BOOLEAN, geminiKey : BOOLEAN,
     xaiModel : {"default", "invalid"}, falModel : {"default", "invalid"},
     geminiModel : {"default", "imagen", "invalid"}]

HasKey(provider) ==
    CASE provider = "xai" -> settings.xaiKey
      [] provider = "fal" -> settings.falKey
      [] provider = "gemini" -> settings.geminiKey
      [] OTHER -> FALSE

Model(provider) ==
    CASE provider = "xai" -> settings.xaiModel
      [] provider = "fal" -> settings.falModel
      [] provider = "gemini" -> settings.geminiModel
      [] OTHER -> "invalid"

CanResolve(provider) == HasKey(provider) /\ Model(provider) # "invalid"
Ready == IF KeyOnlyReadiness THEN HasKey(settings.provider) ELSE CanResolve(settings.provider)
Chosen == IF override = "use saved" THEN settings.provider ELSE override

ExpectedRoute ==
    CASE Chosen = "xai" -> "xai"
      [] Chosen = "fal" -> "fal"
      [] Model(Chosen) = "imagen" -> "predict"
      [] OTHER -> "generateContent"

Init ==
    /\ settings \in Settings
    /\ override \in Providers \cup {"use saved", "unsupported"}
    /\ authorized \in BOOLEAN
    /\ validRequest \in BOOLEAN
    /\ previous \in Before
    /\ phase = "start"
    /\ route = "none"
    /\ disk = previous

StartRequest ==
    /\ phase = "start"
    /\ authorized /\ validRequest /\ CanResolve(Chosen)
    /\ phase' = "waiting for image"
    /\ route' = IF LegacyGeminiOnly /\ Chosen = "gemini"
                THEN "predict" ELSE ExpectedRoute
    /\ UNCHANGED <<settings, override, authorized, validRequest, previous, disk>>

RejectRequest ==
    /\ phase = "start"
    /\ ~(authorized /\ validRequest /\ CanResolve(Chosen))
    /\ phase' = "failed"
    /\ UNCHANGED <<settings, override, authorized, validRequest, previous, route, disk>>

ReceiveImage ==
    /\ phase = "waiting for image"
    /\ phase' = "decoded"
    /\ UNCHANGED <<settings, override, authorized, validRequest, previous, route, disk>>

StagePng ==
    /\ phase = "decoded"
    /\ phase' = "encoded and flushed"
    /\ UNCHANGED <<settings, override, authorized, validRequest, previous, route, disk>>

PublishPng ==
    /\ phase = "encoded and flushed"
    /\ phase' = "published"
    /\ disk' = "new PNG"
    /\ UNCHANGED <<settings, override, authorized, validRequest, previous, route>>

FailBeforePublication ==
    /\ phase \in {"waiting for image", "decoded", "encoded and flushed"}
    /\ phase' = "failed"
    /\ UNCHANGED <<settings, override, authorized, validRequest, previous, route, disk>>

ReturnAsset ==
    /\ phase = "published"
    /\ phase' = "returned"
    /\ UNCHANGED <<settings, override, authorized, validRequest, previous, route, disk>>

Done == phase \in {"failed", "returned"} /\ UNCHANGED vars

Next ==
    StartRequest \/ RejectRequest \/ ReceiveImage \/ StagePng \/ PublishPng
    \/ FailBeforePublication \/ ReturnAsset \/ Done

RequestRequiresAuthorizationAndEndpoint ==
    route # "none" => authorized /\ validRequest /\ CanResolve(Chosen)

CorrectProviderProtocol == route # "none" => route = ExpectedRoute

AssetPathContainsCompletePng ==
    disk = IF phase \in {"published", "returned"} THEN "new PNG" ELSE previous

EndpointReady == Ready = CanResolve(settings.provider)
====
