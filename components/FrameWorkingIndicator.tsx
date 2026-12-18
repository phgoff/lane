import { type AnimatedNode, colorScheme, reduceMotion, Shader, token, View } from "nsh";
import { isLinuxOs } from "../ui";

const WORKING_BEAM_WGSL = `
struct Uniforms {
  ink: vec4f,
  motion: f32,
  left_align: f32,
};

fn shade(uv: vec2f) -> vec4f {
  let sz = max(nsh.size, vec2f(8.0, 11.0));
  let p = uv * sz;
  let cy = sz.y * 0.5;
  let dy = abs(p.y - cy);

  let core_y = 1.0 - smoothstep(0.95, 1.55, dy);
  let halo_y = exp(-pow(dy / 2.55, 2.0)) * (1.0 - smoothstep(4.2, 5.4, dy));
  let end_mask = smoothstep(0.0, 2.0, p.x) * smoothstep(sz.x, max(0.0, sz.x - 2.0), p.x);
  let right_fade = mix(1.0, smoothstep(sz.x, max(0.0, sz.x - 16.0), p.x), uniforms.left_align);

  var beam_x = 0.0;
  var tail_tint = 0.0;
  if (uniforms.left_align > 0.5) {
    let period = 210.0;
    let speed = 165.0;
    let rel = fract((p.x - nsh.time * speed) / period);
    let ahead = rel * period;
    let behind = (1.0 - rel) * period;
    let lead = exp(-pow(ahead / 10.5, 2.0));
    let tail = exp(-pow(behind / 46.0, 1.55));
    beam_x = select(tail, lead, rel < 0.25);
    tail_tint = select(tail * smoothstep(0.0, 18.0, behind), 0.0, rel < 0.25);
  } else {
    let span = max(sz.x, 12.0);
    let cycle = fract(nsh.time * 0.92);
    let head_x = mix(-span * 0.28, span * 1.28, cycle);
    let dx = p.x - head_x;
    let lead = exp(-pow(max(dx, 0.0) / max(span * 0.16, 2.0), 2.0));
    let tail = exp(-pow(max(-dx, 0.0) / max(span * 0.44, 4.0), 1.6));
    beam_x = select(tail, lead, dx >= 0.0);
    tail_tint = select(tail * smoothstep(0.0, max(span * 0.18, 2.0), -dx), 0.0, dx >= 0.0);
  }

  let calm_beam = 0.45 + 0.35 * (1.0 - min(abs(uv.x - 0.5) * 1.8, 1.0));
  let energy = mix(calm_beam, beam_x, uniforms.motion);

  let base_col = uniforms.ink.rgb;
  let indigo_tail = mix(base_col, vec3f(0.506, 0.549, 0.973), 0.34);
  let spec_core = mix(base_col, vec3f(0.84, 0.93, 1.0), 0.62);
  let col = mix(mix(base_col, indigo_tail, tail_tint * 0.65), spec_core, pow(max(energy, 0.0), 2.6) * core_y);

  let track_alpha = core_y * 0.16;
  let beam_alpha = energy * core_y * 0.94 + energy * halo_y * 0.36;
  let alpha = clamp(track_alpha + beam_alpha, 0.0, 1.0) * end_mask * right_fade;
  return vec4f(col, uniforms.ink.a * alpha);
}
`;

const FRAME_WORKING_BEAM_WGSL = `
struct Uniforms {
  ink: vec4f,
  box_x: f32,
  box_y: f32,
  box_w: f32,
  box_h: f32,
  radius: f32,
  motion: f32,
  dark: f32,
};

fn sd_rounded_box(p: vec2f, b: vec2f, r: f32) -> f32 {
  let rr = min(max(r, 0.0), min(b.x, b.y));
  let q = abs(p) - b + vec2f(rr);
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - rr;
}

fn shade(uv: vec2f) -> vec4f {
  let bw = uniforms.box_w;
  let bh = uniforms.box_h;
  if (bw <= 1.0 || bh <= 1.0) {
    return vec4f(0.0);
  }
  let p = uv * nsh.size;
  let half_size = vec2f(bw * 0.5, bh * 0.5);
  let center = vec2f(uniforms.box_x, uniforms.box_y) + half_size;
  let rel = p - center;
  let d = sd_rounded_box(rel, half_size, uniforms.radius);

  // Strictly outside the frame perimeter (zero tint over frame pixels), with room for a crisp rim + soft outer glow.
  if (d < -0.4 || d > 8.5) {
    return vec4f(0.0);
  }

  // True constant-speed clockwise perimeter progress [0, 1) across all 4 edges (top -> right -> bottom -> left).
  let clamped = clamp(rel, -half_size, half_size);
  let perim = max(4.0 * (half_size.x + half_size.y), 1.0);
  let ex = abs(rel.x) - half_size.x;
  let ey = abs(rel.y) - half_size.y;
  var dist_along = 0.0;
  if (ey >= ex) {
    if (rel.y < 0.0) {
      dist_along = clamped.x + half_size.x;
    } else {
      dist_along = 2.0 * half_size.x + 2.0 * half_size.y + (half_size.x - clamped.x);
    }
  } else {
    if (rel.x >= 0.0) {
      dist_along = 2.0 * half_size.x + (clamped.y + half_size.y);
    } else {
      dist_along = 4.0 * half_size.x + 2.0 * half_size.y + (half_size.y - clamped.y);
    }
  }

  let base_phase = dist_along / perim - nsh.time * 0.36;
  let primary_u = fract(base_phase);
  let echo_u = fract(base_phase + 0.5);

  let primary_arc = smoothstep(0.32, 0.93, primary_u) * (1.0 - smoothstep(0.955, 1.0, primary_u));
  let primary_head = smoothstep(0.82, 0.945, primary_u) * (1.0 - smoothstep(0.96, 1.0, primary_u));
  let echo_arc = smoothstep(0.46, 0.93, echo_u) * (1.0 - smoothstep(0.96, 1.0, echo_u)) * 0.58;
  let echo_head = smoothstep(0.84, 0.945, echo_u) * (1.0 - smoothstep(0.96, 1.0, echo_u)) * 0.45;

  let beam = mix(0.48, clamp(primary_arc + echo_arc, 0.0, 1.0), uniforms.motion);
  let head = clamp(primary_head + echo_head, 0.0, 1.0) * uniforms.motion;
  let tail_mix = clamp((primary_arc - primary_head) + (echo_arc - echo_head) * 0.7, 0.0, 1.0) * uniforms.motion;

  // Crisp ~2.0pt outer stroke + controlled outer bloom strictly outside the artboard.
  let stroke = smoothstep(-0.35, 0.15, d) * (1.0 - smoothstep(1.65, 2.35, d));
  let outer_glow = exp(-pow(max(d - 0.85, 0.0) / 2.7, 2.0)) * smoothstep(-0.2, 0.25, d) * (1.0 - smoothstep(6.2, 8.2, d));

  let base_alpha = mix(0.34, 0.38, uniforms.dark);
  let peak_boost = mix(0.64, 0.62, uniforms.dark);
  let stroke_alpha = stroke * (base_alpha + beam * peak_boost);
  let glow_strength = mix(0.28, 0.42, uniforms.dark);
  let glow_alpha = outer_glow * (0.06 + beam * glow_strength + head * 0.18);
  let alpha = clamp(max(stroke_alpha, glow_alpha), 0.0, 0.98);

  let base_col = uniforms.ink.rgb;
  let tail_col = mix(base_col, vec3f(0.35, 0.33, 0.95), mix(0.34, 0.28, uniforms.dark));
  // Light mode deepens/saturates the comet head so it pops on white/light-gray; dark mode gleams bright cyan-white.
  let light_head = mix(base_col, vec3f(0.08, 0.30, 0.96), 0.58);
  let dark_head = mix(base_col, vec3f(0.84, 0.95, 1.0), 0.64);
  let head_col = mix(light_head, dark_head, uniforms.dark);
  let col = mix(mix(base_col, tail_col, tail_mix * 0.55), head_col, head);

  return vec4f(col, uniforms.ink.a * alpha);
}
`;

export function FrameWorkingBeam(props: {
  active: boolean;
  boxX: number | AnimatedNode;
  boxY: number | AnimatedNode;
  boxW: number | AnimatedNode;
  boxH: number | AnimatedNode;
  radius: number | AnimatedNode;
  nativeMetal?: boolean;
  label?: string;
  color?: string;
  testID?: string;
}) {
  const ink = () => {
    void colorScheme();
    return props.color ?? token("accent");
  };

  const staticMotion = () => reduceMotion() || isLinuxOs();

  return (
    <If when={props.active}>
      <View
        testID={props.testID ?? "frame-working-indicator"}
        accessibilityLabel={props.label ?? "Agent working"}
        class="absolute inset-0 pointer-events-none"
      >
        <If
          when={!props.nativeMetal}
          else={<View testID="frame-working-beam" class="absolute inset-0 pointer-events-none" />}
        >
          <Shader
            testID="frame-working-beam"
            source={FRAME_WORKING_BEAM_WGSL}
            paused={staticMotion()}
            uniforms={{
              ink: ink(),
              box_x: props.boxX,
              box_y: props.boxY,
              box_w: props.boxW,
              box_h: props.boxH,
              radius: props.radius,
              motion: staticMotion() ? 0 : 1,
              dark: colorScheme() === "dark" ? 1 : 0,
            }}
            class="absolute inset-0 pointer-events-none"
          />
        </If>
      </View>
    </If>
  );
}

const RACE_BUILDING_SHIMMER_WGSL = `
struct Uniforms {
  dark: f32,
  motion: f32,
  phase_offset: f32,
};

fn shade(uv: vec2f) -> vec4f {
  let sz = max(nsh.size, vec2f(1.0, 1.0));
  let wx = clamp(sz.x / sz.y, 0.55, 1.75);
  // Diagonal axis from top-left (0.0) to bottom-right (1.0)
  let diag = (uv.x * wx + uv.y) / (wx + 1.0);

  let cycle = fract(nsh.time * 0.52 + uniforms.phase_offset);
  let sweep_t = smoothstep(0.0, 0.88, cycle);
  let beam_pos = mix(-0.30, 1.30, sweep_t);
  let dist = diag - beam_pos;

  // Silky broad diagonal beam + crisp secondary specular ribbon
  let primary = exp(-pow(dist / 0.14, 2.0));
  let specular = exp(-pow((dist + 0.08) / 0.055, 2.0)) * 0.45;
  let halo = exp(-pow(dist / 0.28, 2.0)) * 0.35;
  let active_beam = clamp(primary * 0.88 + specular + halo, 0.0, 1.0);
  let calm_beam = exp(-pow((diag - 0.45) / 0.30, 2.0)) * 0.72;
  let beam = mix(calm_beam, active_beam, uniforms.motion);

  // Light mode: quiet airy alabaster veil outside the beam -> radiant pure white inside the sweeping beam.
  let light_veil = vec3f(0.905, 0.916, 0.938);
  let light_alpha = (1.0 - beam) * 0.64;

  // Dark mode: crisp soft white diagonal beam gliding across the dark card.
  let dark_sheen = vec3f(1.0, 1.0, 1.0);
  let dark_alpha = beam * 0.135;

  let col = mix(light_veil, dark_sheen, uniforms.dark);
  let alpha = mix(light_alpha, dark_alpha, uniforms.dark);
  return vec4f(col, alpha);
}
`;

export function RaceBuildingShimmer(props: {
  active: boolean;
  phaseOffset?: number;
  testID?: string;
}) {
  const staticMotion = () => reduceMotion() || isLinuxOs();
  return (
    <If when={props.active}>
      <Shader
        testID={props.testID ?? "race-building-shimmer"}
        source={RACE_BUILDING_SHIMMER_WGSL}
        paused={staticMotion()}
        uniforms={{
          dark: colorScheme() === "dark" ? 1 : 0,
          motion: staticMotion() ? 0 : 1,
          phase_offset: props.phaseOffset ?? 0,
        }}
        class="absolute inset-0 pointer-events-none"
      />
    </If>
  );
}

export function FrameWorkingIndicator(props: {
  active: boolean;
  width?: number;
  fill?: boolean;
  label?: string;
  color?: string;
}) {
  const width = () => Math.max(0, Math.floor(props.width ?? 72));
  const staticMotion = () => reduceMotion() || isLinuxOs();
  const ink = () => {
    void colorScheme();
    return props.color ?? token("accent");
  };

  return (
    <If when={props.active && width() >= 8}>
      <View
        testID="frame-working-indicator"
        accessibilityLabel={props.label ?? "Agent working"}
        class="relative items-center justify-center overflow-hidden h-[11px]"
        classList={{ "min-w-0 flex-1": props.fill === true, "shrink-0": !props.fill }}
        style={{ width: props.fill ? undefined : width() }}
      >
        <Shader
          testID="frame-working-dots"
          source={WORKING_BEAM_WGSL}
          paused={staticMotion()}
          uniforms={{ ink: ink(), motion: staticMotion() ? 0 : 1, left_align: props.fill ? 1 : 0 }}
          class="h-[11px] pointer-events-none"
          classList={{ "absolute left-0 top-0": props.fill === true }}
          style={{ width: width() }}
        />
      </View>
    </If>
  );
}
