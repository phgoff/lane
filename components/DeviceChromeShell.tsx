// Keeps {props.children} mounted inside a single stable viewport container across chrome toggles
// so WebViews never unmount/remount or flash white.
import { Canvas, colorScheme, type JSX, Path2D, Text, token, View } from "nsh";
import type { DesignFrame } from "../types";
import { CONTINUOUS_CURVE, isLinuxOs } from "../ui";
import {
  CHROME_BAR_TEXT_DARK,
  CHROME_BAR_TEXT_LIGHT,
  CHROME_BEZEL_RIM,
  CHROME_BUTTON_FILL,
  CHROME_CAMERA_FILL,
  chromeOffsets,
  IOS_STATUS_BATTERY_FILL,
  IOS_STATUS_BATTERY_OUTLINE,
  IOS_STATUS_BATTERY_TIP_ALPHA,
  IOS_STATUS_BATTERY_TIP_PATH,
  IOS_STATUS_CELLULAR_BARS,
  IOS_STATUS_CLUSTER_HEIGHT,
  IOS_STATUS_CLUSTER_WIDTH,
  IOS_STATUS_WIFI_PATHS,
  IOS_STATUS_WIFI_TRANSFORM,
  TRAFFIC_LIGHT_COLORS,
} from "../ui/device-catalog";

export function DeviceChromeShell(props: {
  frame: DesignFrame;
  chromeOn: boolean;
  isSelected: boolean;
  transparentSurface?: boolean;
  boxShadow?: string;
  testIDPrefix?: string;
  children?: JSX.Element;
}) {
  const prefix = () => props.testIDPrefix ?? "";
  const offsets = () => chromeOffsets(props.frame, props.chromeOn);
  const kind = () => offsets().kind;
  const isHandheld = () => kind() === "handheld";
  const isWindow = () => kind() === "window";
  const cameraKind = () => offsets().spec.cameraKind;
  const isPill = () => cameraKind() === "pill";
  const isNotch = () => cameraKind() === "notch" || cameraKind() === "sensor-bar";
  const isCircle = () => cameraKind() === "circle";
  const hasCameraCutout = () => isPill() || isNotch() || isCircle();
  // Real iPhone 15/16 Pro (393pt): Dynamic Island ~124x36pt at top=11pt (midpoint y=29pt),
  // scaling up to 126x36pt on 402-440pt frames while staying cleanly above 54-58pt headers.
  const cameraWidth = () => {
    if (isPill()) return Math.round(Math.min(126, Math.max(106, props.frame.width * 0.315)));
    if (isNotch()) return Math.round(Math.min(162, Math.max(134, props.frame.width * 0.4)));
    if (isCircle()) return 14;
    return 0;
  };
  const cameraHeight = () => {
    if (isPill()) return 36;
    if (isNotch()) return 30;
    if (isCircle()) return 14;
    return 0;
  };
  const statusBarTop = () => (isNotch() ? 0 : 11);
  const statusBarHeight = () => {
    if (isPill()) return 36;
    if (isNotch()) return 44;
    return 32;
  };
  const cameraTop = () => (isPill() || isNotch() ? 0 : Math.round((statusBarHeight() - cameraHeight()) / 2));
  const earWidth = () => {
    if (isPill() || isNotch()) {
      return Math.max(88, Math.floor((props.frame.width - cameraWidth()) / 2));
    }
    return Math.max(88, Math.min(134, Math.floor(props.frame.width * 0.34)));
  };
  const earOuterInset = () => {
    if (isPill()) return 8;
    if (isNotch()) return 4;
    return 16;
  };
  const dark = () => colorScheme() === "dark";
  const barFg = () => (dark() ? CHROME_BAR_TEXT_DARK : CHROME_BAR_TEXT_LIGHT);

  const outerBg = () => {
    void colorScheme();
    if (props.transparentSurface) return "transparent";
    if (isHandheld()) return token("bezel");
    if (isWindow()) return token("card");
    return props.frame.background ?? token("card");
  };

  const outerBorderColor = () => {
    void colorScheme();
    if (isHandheld()) return CHROME_BEZEL_RIM;
    if (isWindow()) return dark() ? token("border") : token("hairline");
    if (props.isSelected || props.transparentSurface) return "transparent";
    return dark() ? token("border") : token("hairline");
  };

  const outerShadow = () => {
    if (props.boxShadow !== undefined) return props.boxShadow;
    if (props.transparentSurface || isLinuxOs()) return undefined;
    if (isHandheld()) {
      return "0 12px 28px rgba(0, 0, 0, 0.16)";
    }
    if (isWindow()) {
      return "0 10px 24px rgba(0, 0, 0, 0.10)";
    }
    // Frameless artboards stay flat per DESIGN_RULES.md and avoid offscreen shadow rasterization during zoom.
    return undefined;
  };

  const frameBg = () => {
    void colorScheme();
    if (props.transparentSurface) return "transparent";
    return props.frame.background ?? token("card");
  };

  return (
    <View
      class="relative"
      style={{
        width: props.frame.width + offsets().padLeft + offsets().padRight,
        height: props.frame.height + offsets().padTop + offsets().padBottom,
        paddingTop: offsets().padTop,
        paddingRight: offsets().padRight,
        paddingBottom: offsets().padBottom,
        paddingLeft: offsets().padLeft,
        borderRadius: offsets().outerRadius,
        borderCurve: isHandheld() || isWindow() || offsets().outerRadius > 4 ? CONTINUOUS_CURVE : undefined,
        backgroundColor: outerBg(),
        overflow: isWindow() ? "hidden" : undefined,
        boxShadow: outerShadow(),
      }}
    >
      <If when={isHandheld() && offsets().spec.form === "phone"}>
        <View
          class="absolute -left-[3px] top-19 w-[3px] h-5.5 rounded-xs pointer-events-none"
          style={{ backgroundColor: CHROME_BUTTON_FILL }}
        />
        <View
          class="absolute -left-[3px] top-28 w-[3px] h-11 rounded-xs pointer-events-none"
          style={{ backgroundColor: CHROME_BUTTON_FILL }}
        />
        <View
          class="absolute -left-[3px] top-41.5 w-[3px] h-11 rounded-xs pointer-events-none"
          style={{ backgroundColor: CHROME_BUTTON_FILL }}
        />
        <View
          class="absolute -right-[3px] top-33 w-[3px] h-15.5 rounded-xs pointer-events-none"
          style={{ backgroundColor: CHROME_BUTTON_FILL }}
        />
      </If>

      <If when={isWindow()}>
        <View
          testID={`${prefix()}window-titlebar-${props.frame.id}`}
          class="flex-row items-center justify-between border-b border-hairline bg-field px-3 absolute top-0 right-0 left-0"
          style={{ height: offsets().padTop }}
        >
          <View class="flex-row items-center gap-1.5">
            <View
              class="size-[9px] rounded-full"
              style={{ backgroundColor: TRAFFIC_LIGHT_COLORS[0] }}
            />
            <View
              class="size-[9px] rounded-full"
              style={{ backgroundColor: TRAFFIC_LIGHT_COLORS[1] }}
            />
            <View
              class="size-[9px] rounded-full"
              style={{ backgroundColor: TRAFFIC_LIGHT_COLORS[2] }}
            />
          </View>
          <Text
            class="flex-1 text-center text-muted-foreground px-4 text-(--type-control-size)/(--type-control-leading) line-clamp-1"
          >
            {props.frame.title}
          </Text>
          <View class="w-10.5" />
        </View>
      </If>

      <View
        class="overflow-hidden relative"
        style={{
          width: props.frame.width,
          height: props.frame.height,
          borderRadius: offsets().innerRadius,
          borderCurve: isHandheld() || offsets().innerRadius > 4 ? CONTINUOUS_CURVE : undefined,
          backgroundColor: frameBg(),
        }}
      >
        {props.children}

        <If when={isHandheld() && offsets().spec.form === "phone"}>
          <View
            testID={`${prefix()}phone-status-bar-${props.frame.id}`}
            class="flex-row items-center justify-between absolute left-0 right-0 z-20 pointer-events-none"
            style={{
              top: statusBarTop(),
              height: statusBarHeight(),
            }}
          >
            {/* Left ear: optically centered 9:41 matching iOS 18 HIG (17pt Semibold at y=29pt) */}
            <View
              class="items-center justify-center"
              style={{
                width: earWidth(),
                height: statusBarHeight(),
                paddingLeft: earOuterInset(),
              }}
            >
              <Text
                class="text-[17px] leading-[20px] font-semibold tracking-[-0.02em]"
                style={{ color: barFg() }}
              >
                9:41
              </Text>
            </View>

            <If when={hasCameraCutout()}>
              <View
                testID={`${prefix()}phone-camera-${props.frame.id}`}
                class="absolute"
                style={{
                  left: (props.frame.width - cameraWidth()) / 2,
                  top: cameraTop(),
                  width: cameraWidth(),
                  height: cameraHeight(),
                  borderRadius: isNotch() ? 0 : Math.ceil(cameraHeight() / 2),
                  borderBottomLeftRadius: isNotch() ? 18 : undefined,
                  borderBottomRightRadius: isNotch() ? 18 : undefined,
                  borderCurve: isNotch() ? CONTINUOUS_CURVE : undefined,
                  backgroundColor: CHROME_CAMERA_FILL,
                }}
              />
            </If>

            {/* Right ear: optically centered Cellular, Wi-Fi & Battery cluster (79x13pt) */}
            <View
              class="items-center justify-center"
              style={{
                width: earWidth(),
                height: statusBarHeight(),
                paddingRight: earOuterInset(),
              }}
            >
              <Canvas
                style={{
                  width: IOS_STATUS_CLUSTER_WIDTH,
                  height: IOS_STATUS_CLUSTER_HEIGHT,
                }}
                draw={(cx) => {
                  void colorScheme();
                  const fg = barFg();
                  cx.save();
                  cx.fillStyle = fg;
                  for (const bar of IOS_STATUS_CELLULAR_BARS) {
                    const rp = new Path2D();
                    rp.roundRect(bar.x, bar.y, bar.w, bar.h, bar.rx);
                    cx.fill(rp);
                  }

                  cx.save();
                  cx.translate(
                    IOS_STATUS_WIFI_TRANSFORM.translateX,
                    IOS_STATUS_WIFI_TRANSFORM.translateY,
                  );
                  cx.scale(
                    IOS_STATUS_WIFI_TRANSFORM.scale,
                    IOS_STATUS_WIFI_TRANSFORM.scale,
                  );
                  cx.translate(
                    -IOS_STATUS_WIFI_TRANSFORM.originX,
                    -IOS_STATUS_WIFI_TRANSFORM.originY,
                  );
                  for (const d of IOS_STATUS_WIFI_PATHS) {
                    cx.fill(new Path2D(d));
                  }
                  cx.restore();

                  const outline = new Path2D();
                  outline.roundRect(
                    IOS_STATUS_BATTERY_OUTLINE.x,
                    IOS_STATUS_BATTERY_OUTLINE.y,
                    IOS_STATUS_BATTERY_OUTLINE.w,
                    IOS_STATUS_BATTERY_OUTLINE.h,
                    IOS_STATUS_BATTERY_OUTLINE.rx,
                  );
                  cx.strokeStyle = fg;
                  cx.lineWidth = IOS_STATUS_BATTERY_OUTLINE.strokeWidth;
                  cx.globalAlpha = IOS_STATUS_BATTERY_OUTLINE.alpha;
                  cx.stroke(outline);

                  cx.globalAlpha = IOS_STATUS_BATTERY_TIP_ALPHA;
                  cx.fill(new Path2D(IOS_STATUS_BATTERY_TIP_PATH));

                  const fill = new Path2D();
                  fill.roundRect(
                    IOS_STATUS_BATTERY_FILL.x,
                    IOS_STATUS_BATTERY_FILL.y,
                    IOS_STATUS_BATTERY_FILL.w,
                    IOS_STATUS_BATTERY_FILL.h,
                    IOS_STATUS_BATTERY_FILL.rx,
                  );
                  cx.globalAlpha = 1;
                  cx.fill(fill);
                  cx.restore();
                }}
              />
            </View>
          </View>
        </If>

        <If when={isHandheld() && offsets().spec.form === "watch"}>
          <View
            class="absolute top-1.5 h-[3px] rounded-full z-20 pointer-events-none"
            style={{
              left: Math.round(props.frame.width * 0.34),
              right: Math.round(props.frame.width * 0.34),
              backgroundColor: CHROME_BUTTON_FILL,
            }}
          />
        </If>

        <If
          when={
            isHandheld() &&
            (offsets().spec.form === "phone" ||
              offsets().spec.form === "tablet")
          }
        >
          <View
            class="absolute bottom-2 h-1 rounded-full opacity-32 z-20 pointer-events-none"
            style={{
              left: Math.round(
                (props.frame.width - Math.min(134, props.frame.width * 0.34)) /
                  2,
              ),
              width: Math.min(134, Math.round(props.frame.width * 0.34)),
              backgroundColor: barFg(),
            }}
          />
        </If>
      </View>

      <View
        testID={`${prefix()}frame-border-overlay-${props.frame.id}`}
        class="absolute inset-0 z-30 pointer-events-none"
        style={{
          borderRadius: offsets().outerRadius,
          borderCurve: isHandheld() || isWindow() || offsets().outerRadius > 4 ? CONTINUOUS_CURVE : undefined,
          borderWidth: isHandheld() ? 1.5 : 1,
          borderColor: outerBorderColor(),
        }}
      />
    </View>
  );
}
