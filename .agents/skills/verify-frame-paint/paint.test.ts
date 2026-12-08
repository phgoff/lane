import { expect, test } from "nsh/test";
import { trackFramePaint } from "../../../components/frame-paint";

test("a completed in-place edit survives an older paint callback", async () => {
  const paint = trackFramePaint();
  const before = "http://localhost/frame?v=1";
  const edited = "http://localhost/frame?v=2";
  const pending = paint.didLoad(undefined, before, before);
  paint.present(edited);
  await pending;
  expect(paint.painted()).toBe(edited);
});

test("unmount and newer navigation discard older paint callbacks", async () => {
  const paint = trackFramePaint();
  const first = "http://localhost/frame?v=1";
  const next = "http://localhost/frame?v=2";
  const pending = paint.didLoad(undefined, first, first);
  paint.reset();
  await pending;
  expect(paint.painted()).toBe(null);
  await paint.didLoad(undefined, next, next);
  await paint.didLoad(undefined, next, first);
  expect(paint.painted()).toBe(next);
});
