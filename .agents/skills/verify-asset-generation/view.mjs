export const title = "Generate an asset without publishing a partial file";
export const state = v => {
  if (v.phase === "start") return "Ready to request";
  if (v.phase === "waiting for image") return "Waiting for provider image";
  if (v.phase === "decoded") return "Image decoded";
  if (v.phase === "encoded and flushed") return "PNG staged";
  if (v.phase === "published") return "PNG published";
  if (v.phase === "returned") return "Asset returned";
  return "Request failed";
};
export const step = action => ({
  StartRequest: "request image",
  RejectRequest: "reject invalid request",
  ReceiveImage: "provider returns image",
  StagePng: "encode and flush PNG",
  PublishPng: "publish complete PNG",
  FailBeforePublication: "generation fails",
  ReturnAsset: "return asset",
  Done: "finish",
})[action];
