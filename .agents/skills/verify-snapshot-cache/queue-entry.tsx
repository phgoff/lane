import { mount, Text } from "nsh";
import { Button } from "nsh/base";
import { scheduleFrameSnapshotCapture } from "../../../store/snapshots";

function QueueCapture() {
  return <Button accessibilityLabel="Capture frames" onPress={() => {
    scheduleFrameSnapshotCapture("project", "home", "old", "light");
    scheduleFrameSnapshotCapture("project", "cart", "first", "light");
    scheduleFrameSnapshotCapture("project", "home", "new", "light");
  }}><Text>Capture frames</Text></Button>;
}

mount(QueueCapture);
