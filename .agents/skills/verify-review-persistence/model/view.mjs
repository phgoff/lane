export const title = "Project comments and canvas references";

export function state(v) {
  let thread = v.comment === "missing" ? "No thread" : `${v.comment === "page" ? "Page" : "Frame"} thread`;
  if (v.drafts.length) thread = "Reply waiting to save";
  if (v.replies.length !== v.acknowledged.length) thread = "Acknowledged reply is missing";
  return {
    Comments: thread,
    References: {
      discovery: v.asset ? "Failed import appears on the canvas" : "Discover images on disk",
      "page-reference": "Image assigned to a page",
      empty: "Saved reference list is empty",
    }[v.index],
  };
}

export function step(action) {
  return {
    PinComment: "Pin a comment",
    BeginReply: "Submit a reply",
    SaveReply: "Persist the reply",
    DeleteThread: "Delete the thread with its replies",
    Import: "Import an image to the page",
    ImportFails: "Image copy remains after import fails",
    RemoveReference: "Remove the reference from the canvas",
  }[action] ?? null;
}
