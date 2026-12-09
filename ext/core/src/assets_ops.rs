use crate::checkpoints::safe_path;
use crate::paths::{self, LaneSettings, DEFAULT_FAL_MODEL, DEFAULT_GEMINI_MODEL, DEFAULT_XAI_MODEL};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::codecs::png::PngEncoder;
use image::{DynamicImage, GenericImageView, ImageEncoder, ImageReader, Rgba, RgbaImage};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs;
use std::io::{BufWriter, Write};
use std::path::Path;
use std::time::Duration;

type Rgb = [u8; 3];
const WHITE: Rgb = [255; 3];
const BLACK: Rgb = [0; 3];
const DEFAULT_TOLERANCE: f64 = 28.0;
const DEFAULT_PAD: i32 = 4;
const ASSET_HTTP_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_JSON_RESPONSE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_IMAGE_DOWNLOAD_BYTES: u64 = 25 * 1024 * 1024;
const NEGATIVE_PROMPT_BASE: &str = "text, letters, typography, watermark, signature, logo, blurry edges, low resolution, deformed geometry, distorted proportions, jpeg artifacts, busy clutter, stock photo cliché, oversaturated neon glow";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CropAssetRequest {
    pub source_path: String,
    pub out_name: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub cutout: bool,
    pub tolerance: Option<f64>,
    #[serde(default)]
    pub trim: bool,
    pub pad: Option<i32>,
    pub upscale: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct CropAssetResult {
    pub path: String,
    pub html_src: String,
    pub width: u32,
    pub height: u32,
    pub opaque_pct: f64,
    pub border_hex: String,
}

#[derive(Debug, Serialize)]
pub struct ReferencePaletteResult {
    pub theme: &'static str,
    pub canvas_bg: String,
    pub surface_1: String,
    pub text_primary: String,
    pub text_muted: String,
    pub accent_candidate: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompileAssetPromptRequest {
    pub subject: String,
    pub style: Option<String>,
    pub aspect_ratio: Option<String>,
    pub background: Option<String>,
    pub theme: Option<String>,
    pub source_path: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct CompiledAssetPalette {
    pub canvas_bg: Option<String>,
    pub surface_1: Option<String>,
    pub text_primary: Option<String>,
    pub accent: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct CompiledAssetPrompt {
    pub prompt: String,
    pub negative_prompt: String,
    pub aspect_ratio: String,
    pub width: u32,
    pub height: u32,
    pub suggested_out_name: String,
    pub theme: String,
    pub palette: CompiledAssetPalette,
    pub configured_provider: String,
    pub ready_for_generation: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GenerateAssetRequest {
    pub prompt: String,
    pub out_name: String,
    pub negative_prompt: Option<String>,
    pub aspect_ratio: Option<String>,
    pub provider: Option<String>,
    #[serde(default)]
    pub source_image: Option<String>,
    #[serde(default)]
    pub cutout: bool,
    pub tolerance: Option<f64>,
    #[serde(default)]
    pub trim: bool,
    pub pad: Option<i32>,
}

#[derive(Debug, Serialize)]
pub struct GenerateAssetResult {
    pub path: String,
    pub html_src: String,
    pub width: u32,
    pub height: u32,
    pub opaque_pct: f64,
    pub provider: String,
    pub model: String,
}

#[derive(Debug, Clone)]
struct GenerationEndpoint {
    provider: String,
    api_key: String,
    model: String,
    endpoint_base: String,
}

fn validate_out_name(out_name: &str) -> Result<&str, String> {
    let name = out_name.strip_suffix(".png").unwrap_or(out_name);
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err("out_name must use letters, numbers, hyphens, or underscores, with an optional .png extension".into());
    }
    Ok(name)
}

pub fn crop_reference_asset(
    proj_dir: &Path,
    req: &CropAssetRequest,
) -> Result<CropAssetResult, String> {
    let name = validate_out_name(&req.out_name)?;
    let path = format!("assets/{name}.png");
    let mut crop = {
        let image = read_reference(proj_dir, &req.source_path)?;
        let (x, y, width, height) = crop_box(req, image.dimensions())?;
        image.crop_imm(x, y, width, height).into_rgba8()
    };
    let border = border_color(&crop);
    let (orig_w, orig_h) = crop.dimensions();
    let upscale_factor = req
        .upscale
        .unwrap_or_else(|| if req.cutout && orig_w.max(orig_h) <= 1200 { 2 } else { 1 })
        .clamp(1, 4);
    if req.cutout {
        let tolerance = req.tolerance.unwrap_or(DEFAULT_TOLERANCE);
        if !tolerance.is_finite() {
            return Err("tolerance must be finite".into());
        }
        let used_studio = try_studio_birefnet_cutout(&mut crop, upscale_factor);
        if !used_studio {
            let used_vision = try_macos_vision_cutout(&mut crop, border);
            if !used_vision {
                if let Some(background) = border {
                    remove_exterior(&mut crop, background, tolerance.clamp(4.0, 120.0));
                }
            }
        }
    } else if upscale_factor > 1 {
        let _ = try_studio_upscale_only(&mut crop, upscale_factor);
    }
    if req.trim {
        crop = trim_transparent(crop, req.pad.unwrap_or(DEFAULT_PAD).clamp(0, 64) as u32);
    }
    let (width, height) = crop.dimensions();
    let opaque_pct = 100.0 * crop.pixels().filter(|pixel| pixel[3] == 255).count() as f64
        / (f64::from(width) * f64::from(height));
    let target = safe_path(proj_dir, Path::new(&path))?;
    save_png(&target, &crop)?;
    Ok(CropAssetResult {
        html_src: format!("../{path}"),
        path,
        width,
        height,
        opaque_pct,
        border_hex: hex(border.unwrap_or(WHITE)),
    })
}

pub fn extract_reference_palette(
    proj_dir: &Path,
    source_path: &str,
) -> Result<ReferencePaletteResult, String> {
    let image = read_reference(proj_dir, source_path)?;
    let (width, height) = image.dimensions();
    let samples = sample_colors(&image);
    let canvas = border_color(&image)
        .or_else(|| {
            samples
                .iter()
                .max_by_key(|(_, count)| *count)
                .map(|(color, _)| *color)
        })
        .unwrap_or(WHITE);
    let canvas_luminance = luminance(canvas);
    let contrast = |color_luminance: f64| {
        (canvas_luminance.max(color_luminance) + 0.05)
            / (canvas_luminance.min(color_luminance) + 0.05)
    };
    let light = contrast(0.0) >= contrast(1.0);
    let ink = if light { BLACK } else { WHITE };
    let colors: Vec<_> = samples
        .into_iter()
        .map(|(rgb, count)| {
            let luminance = luminance(rgb);
            PaletteColor {
                rgb,
                count,
                luminance,
                contrast: contrast(luminance),
                distance_sq: color_distance_sq(rgb, canvas),
            }
        })
        .collect();

    let surface = colors
        .iter()
        .filter(|color| {
            color.distance_sq >= 64.0
                && color.contrast <= 1.65
                && chroma(color.rgb) <= chroma(canvas).saturating_add(20)
        })
        .max_by_key(|color| color.count)
        .map_or_else(|| blend(canvas, ink, 0.07), |color| color.rgb);
    let primary = colors
        .iter()
        .filter(|color| color.contrast >= 4.5 && (color.luminance < canvas_luminance) == light)
        .max_by(|a, b| {
            if light {
                b.luminance.total_cmp(&a.luminance)
            } else {
                a.luminance.total_cmp(&b.luminance)
            }
        })
        .map_or(ink, |color| color.rgb);
    let primary_contrast = contrast(luminance(primary));
    let muted_target = 4.5_f64.min(primary_contrast * 0.8);
    let muted = colors
        .iter()
        .filter(|color| {
            color.contrast >= 3.0
                && color.contrast < primary_contrast
                && (color.luminance < canvas_luminance) == light
                && chroma(color.rgb) <= chroma(primary).saturating_add(20)
        })
        .min_by(|a, b| {
            (a.contrast - muted_target)
                .abs()
                .total_cmp(&(b.contrast - muted_target).abs())
        })
        .map_or_else(
            || {
                (1..=100)
                    .map(|step| blend(canvas, primary, f64::from(step) / 100.0))
                    .find(|&color| contrast(luminance(color)) >= muted_target)
                    .unwrap_or(primary)
            },
            |color| color.rgb,
        );
    let accent = colors
        .iter()
        .filter(|color| color.distance_sq >= 144.0 && chroma(color.rgb) >= 24)
        .max_by(|a, b| {
            saturation(a.rgb)
                .total_cmp(&saturation(b.rgb))
                .then_with(|| chroma(a.rgb).cmp(&chroma(b.rgb)))
                .then_with(|| a.count.cmp(&b.count))
        })
        .map_or(primary, |color| color.rgb);

    Ok(ReferencePaletteResult {
        theme: if light { "light" } else { "dark" },
        canvas_bg: hex(canvas),
        surface_1: hex(surface),
        text_primary: hex(primary),
        text_muted: hex(muted),
        accent_candidate: hex(accent),
        width,
        height,
    })
}

pub fn compile_asset_prompt(
    proj_dir: &Path,
    req: &CompileAssetPromptRequest,
) -> Result<CompiledAssetPrompt, String> {
    let settings = paths::load_settings().unwrap_or_default();
    compile_asset_prompt_with_settings(proj_dir, req, &settings)
}

fn compile_asset_prompt_with_settings(
    proj_dir: &Path,
    req: &CompileAssetPromptRequest,
    settings: &LaneSettings,
) -> Result<CompiledAssetPrompt, String> {
    let subject = req.subject.trim();
    if subject.is_empty() {
        return Err("subject must be non-empty".into());
    }

    let style = req
        .style
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("ui-illustration");
    let style_direction = match style {
        "product-photo" => "Studio product photography, crisp optical focus, subtle softbox lighting, tactile realistic materials, clean editorial framing",
        "ui-illustration" => "Refined editorial UI illustration, crisp silhouette and clean edges, balanced negative space, restrained shading, modern product craft",
        "editorial" => "High-craft editorial artwork, directional gallery lighting, tactile composition, intentional color harmony",
        "3d-icon" => "Minimal tactile 3D icon render, soft global illumination, matte and satin materials, centered isometric framing",
        "avatar" => "Clean studio portrait avatar, natural soft key lighting, centered head-and-shoulders framing, crisp natural detail",
        "minimal-render" => "Minimal architectural render, soft diffused daylight, clean geometry, restrained tonal range",
        _ => {
            return Err(
                "style must be one of product-photo, ui-illustration, editorial, 3d-icon, avatar, or minimal-render"
                    .into(),
            )
        }
    };

    let aspect_ratio = req
        .aspect_ratio
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("1:1");
    let (width, height) = dimensions_for_aspect_ratio(aspect_ratio)?;

    let background = req
        .background
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("surface");
    if !matches!(background, "transparent" | "surface" | "match-theme") {
        return Err("background must be one of transparent, surface, or match-theme".into());
    }

    let reference_palette = match req
        .source_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(source_path) => Some(extract_reference_palette(proj_dir, source_path)?),
        None => None,
    };

    let theme = match req
        .theme
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some("light") => "light",
        Some("dark") => "dark",
        Some(_) => return Err("theme must be light or dark".into()),
        None => reference_palette
            .as_ref()
            .map_or("light", |palette| palette.theme),
    };

    let mut palette = read_project_tokens_palette(proj_dir, theme);
    if let Some(ref ref_palette) = reference_palette {
        if palette.canvas_bg.is_none() {
            palette.canvas_bg = Some(ref_palette.canvas_bg.clone());
        }
        if palette.surface_1.is_none() {
            palette.surface_1 = Some(ref_palette.surface_1.clone());
        }
        if palette.text_primary.is_none() {
            palette.text_primary = Some(ref_palette.text_primary.clone());
        }
        if palette.accent.is_none() {
            palette.accent = Some(ref_palette.accent_candidate.clone());
        }
    }

    let guidelines_cue = read_guidelines_cue(proj_dir);
    let lighting_cue = if theme == "dark" {
        "Tuned for a dark UI surface with controlled highlights and deep clean shadows"
    } else {
        "Tuned for a light UI surface with clean airy highlights and gentle shadows"
    };

    let background_cue = match background {
        "transparent" => "Isolated subject centered on a flat uniform matte neutral backdrop with crisp silhouette separation for clean cutout extraction, no floor shadows or gradients".to_owned(),
        "surface" => {
            if let Some(surface) = palette.surface_1.as_deref().or(palette.canvas_bg.as_deref()) {
                format!("Composed cleanly on a matte UI surface backdrop harmonized with {surface}")
            } else {
                "Composed cleanly on a calm matte neutral UI surface backdrop".to_owned()
            }
        }
        "match-theme" => {
            if let Some(canvas) = palette.canvas_bg.as_deref() {
                format!("Seamless backdrop matching the {theme} theme canvas tone ({canvas})")
            } else {
                format!("Seamless backdrop matching a {theme} theme canvas")
            }
        }
        _ => unreachable!("validated above"),
    };

    let mut palette_parts = Vec::new();
    if let Some(bg) = &palette.canvas_bg {
        palette_parts.push(format!("canvas {bg}"));
    }
    if let Some(surface) = &palette.surface_1 {
        palette_parts.push(format!("surface {surface}"));
    }
    if let Some(ink) = &palette.text_primary {
        palette_parts.push(format!("ink {ink}"));
    }
    if let Some(accent) = &palette.accent {
        palette_parts.push(format!("accent {accent}"));
    }

    let mut clauses = vec![
        format!("{subject}."),
        format!("{style_direction}."),
        format!("{lighting_cue}."),
        format!("{background_cue}."),
    ];
    if !palette_parts.is_empty() {
        clauses.push(format!("Palette cues: {}.", palette_parts.join(", ")));
    }
    if let Some(cue) = guidelines_cue {
        clauses.push(format!("Brand direction: {cue}."));
    }
    if let Some(notes) = req
        .notes
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        clauses.push(format!(
            "Additional direction: {}.",
            notes.trim_end_matches('.')
        ));
    }
    clauses.push("No embedded text, letters, numbers, logos, watermarks, or UI chrome.".into());

    let configured_provider = if settings.ai_asset_provider.trim().is_empty() {
        "none".to_owned()
    } else {
        settings.ai_asset_provider.clone()
    };
    let ready_for_generation = resolve_generation_endpoint(settings, None).is_ok();

    Ok(CompiledAssetPrompt {
        prompt: clauses.join(" "),
        negative_prompt: NEGATIVE_PROMPT_BASE.to_owned(),
        aspect_ratio: aspect_ratio.to_owned(),
        width,
        height,
        suggested_out_name: slugify_asset_name(subject),
        theme: theme.to_owned(),
        palette,
        configured_provider,
        ready_for_generation,
    })
}

pub fn generate_asset(
    proj_dir: &Path,
    req: &GenerateAssetRequest,
) -> Result<GenerateAssetResult, String> {
    let settings = paths::load_settings()?;
    let endpoint = resolve_generation_endpoint(&settings, req.provider.as_deref())?;
    generate_asset_with_endpoint(proj_dir, req, &endpoint)
}

fn resolve_generation_endpoint(
    settings: &LaneSettings,
    provider_override: Option<&str>,
) -> Result<GenerationEndpoint, String> {
    let provider = provider_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(settings.ai_asset_provider.trim());
    match provider {
        "" | "none" => Err(
            "No AI asset provider is configured. Use compile_asset_prompt for an offline prompt, or ask the user to configure an xAI, fal.ai, or Gemini key in Settings, AI Assets."
                .into(),
        ),
        "xai" => {
            let api_key = settings.xai_api_key.trim();
            if api_key.is_empty() {
                return Err(
                    "xAI API key is not configured. Use compile_asset_prompt, or ask the user to add an xAI key in Settings, AI Assets."
                        .into(),
                );
            }
            let model = settings.xai_model.trim();
            let model = if model.is_empty() {
                DEFAULT_XAI_MODEL
            } else {
                model
            };
            validate_model_segment(model)?;
            Ok(GenerationEndpoint {
                provider: "xai".into(),
                api_key: api_key.to_owned(),
                model: model.to_owned(),
                endpoint_base: "https://api.x.ai".into(),
            })
        }
        "fal" => {
            let api_key = settings.fal_api_key.trim();
            if api_key.is_empty() {
                return Err(
                    "fal.ai API key is not configured. Use compile_asset_prompt, or ask the user to add a fal.ai key in Settings, AI Assets."
                        .into(),
                );
            }
            let model = settings.fal_model.trim();
            let model = if model.is_empty() {
                DEFAULT_FAL_MODEL
            } else {
                model
            };
            validate_model_segment(model)?;
            Ok(GenerationEndpoint {
                provider: "fal".into(),
                api_key: api_key.to_owned(),
                model: model.to_owned(),
                endpoint_base: "https://fal.run".into(),
            })
        }
        "gemini" => {
            let api_key = settings.gemini_api_key.trim();
            if api_key.is_empty() {
                return Err(
                    "Gemini API key is not configured. Use compile_asset_prompt, or ask the user to add a Gemini key in Settings, AI Assets."
                        .into(),
                );
            }
            let model = settings.gemini_model.trim();
            let model = if model.is_empty() {
                DEFAULT_GEMINI_MODEL
            } else {
                model
            };
            validate_model_segment(model)?;
            Ok(GenerationEndpoint {
                provider: "gemini".into(),
                api_key: api_key.to_owned(),
                model: model.to_owned(),
                endpoint_base: "https://generativelanguage.googleapis.com".into(),
            })
        }
        _ => Err(
            "Unsupported AI asset provider. Choose xai, fal, or gemini in Settings, AI Assets.".into(),
        ),
    }
}

fn validate_model_segment(model: &str) -> Result<(), String> {
    if model.is_empty()
        || model.starts_with('/')
        || model.contains("..")
        || model.contains('?')
        || model.contains('#')
        || model.chars().any(char::is_whitespace)
    {
        return Err("Invalid AI asset model identifier.".into());
    }
    Ok(())
}

fn generate_asset_with_endpoint(
    proj_dir: &Path,
    req: &GenerateAssetRequest,
    endpoint: &GenerationEndpoint,
) -> Result<GenerateAssetResult, String> {
    let prompt = req.prompt.trim();
    if prompt.is_empty() {
        return Err("prompt must be non-empty".into());
    }
    let name = validate_out_name(&req.out_name)?;
    let aspect_ratio = req
        .aspect_ratio
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("1:1");
    let (req_width, req_height) = dimensions_for_aspect_ratio(aspect_ratio)?;
    if req.cutout {
        let tolerance = req.tolerance.unwrap_or(DEFAULT_TOLERANCE);
        if !tolerance.is_finite() {
            return Err("tolerance must be finite".into());
        }
    }
    let path = format!("assets/{name}.png");
    let target = safe_path(proj_dir, Path::new(&path))?;

    let agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(ASSET_HTTP_TIMEOUT))
        .max_redirects(3)
        .build()
        .new_agent();

    let raw_bytes = match endpoint.provider.as_str() {
        "xai" => call_xai_provider(
            &agent,
            endpoint,
            proj_dir,
            prompt,
            req.negative_prompt.as_deref(),
            aspect_ratio,
            req.source_image.as_deref(),
        )?,
        "fal" => call_fal_provider(
            &agent,
            endpoint,
            prompt,
            req.negative_prompt.as_deref(),
            req_width,
            req_height,
        )?,
        "gemini" => call_gemini_provider(
            &agent,
            endpoint,
            prompt,
            req.negative_prompt.as_deref(),
            aspect_ratio,
        )?,
        _ => return Err("Unsupported AI asset provider.".into()),
    };

    let mut rgba = image::load_from_memory(&raw_bytes)
        .map_err(|error| format!("Decode generated image: {error}"))?
        .into_rgba8();

    if req.cutout {
        if let Some(background) = border_color(&rgba) {
            let tolerance = req.tolerance.unwrap_or(DEFAULT_TOLERANCE).clamp(4.0, 120.0);
            remove_exterior(&mut rgba, background, tolerance);
        }
    }
    if req.trim {
        rgba = trim_transparent(rgba, req.pad.unwrap_or(DEFAULT_PAD).clamp(0, 64) as u32);
    }

    let (width, height) = rgba.dimensions();
    let opaque_pct = 100.0 * rgba.pixels().filter(|pixel| pixel[3] == 255).count() as f64
        / (f64::from(width) * f64::from(height));
    save_png(&target, &rgba)?;

    Ok(GenerateAssetResult {
        html_src: format!("../{path}"),
        path,
        width,
        height,
        opaque_pct,
        provider: endpoint.provider.clone(),
        model: endpoint.model.clone(),
    })
}

fn detect_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "image/png"
    }
}

fn call_xai_provider(
    agent: &ureq::Agent,
    endpoint: &GenerationEndpoint,
    proj_dir: &Path,
    prompt: &str,
    negative_prompt: Option<&str>,
    aspect_ratio: &str,
    source_image: Option<&str>,
) -> Result<Vec<u8>, String> {
    let full_prompt = match negative_prompt.map(str::trim).filter(|value| !value.is_empty()) {
        Some(neg) => format!("{prompt}\nAvoid: {neg}."),
        None => prompt.to_owned(),
    };
    let source = source_image.map(str::trim).filter(|value| !value.is_empty());
    let (url, payload) = if let Some(rel_src) = source {
        let src_path = safe_path(proj_dir, Path::new(rel_src))?;
        let meta = fs::metadata(&src_path)
            .map_err(|err| format!("Read source_image `{rel_src}`: {err}"))?;
        if meta.len() > MAX_IMAGE_DOWNLOAD_BYTES {
            return Err("source_image exceeds the 25 MB limit.".into());
        }
        let bytes = fs::read(&src_path)
            .map_err(|err| format!("Read source_image `{rel_src}`: {err}"))?;
        let mime = detect_image_mime(&bytes);
        let data_uri = format!("data:{mime};base64,{}", STANDARD.encode(&bytes));
        (
            format!("{}/v1/images/edits", endpoint.endpoint_base.trim_end_matches('/')),
            json!({
                "model": endpoint.model,
                "prompt": full_prompt,
                "image": { "url": data_uri, "type": "image_url" },
                "aspect_ratio": aspect_ratio,
                "n": 1,
                "response_format": "b64_json"
            }),
        )
    } else {
        (
            format!(
                "{}/v1/images/generations",
                endpoint.endpoint_base.trim_end_matches('/')
            ),
            json!({
                "model": endpoint.model,
                "prompt": full_prompt,
                "aspect_ratio": aspect_ratio,
                "n": 1,
                "response_format": "b64_json"
            }),
        )
    };

    let mut response = agent
        .post(&url)
        .header("Authorization", &format!("Bearer {}", endpoint.api_key))
        .header("Accept", "application/json")
        .send_json(payload)
        .map_err(|err| {
            format!(
                "xAI image request failed: {}",
                sanitize_provider_error(&err.to_string(), &endpoint.api_key)
            )
        })?;

    let status = response.status().as_u16();
    let body_text = response
        .body_mut()
        .with_config()
        .limit(MAX_JSON_RESPONSE_BYTES)
        .read_to_string()
        .map_err(|err| {
            format!(
                "Read xAI image response: {}",
                sanitize_provider_error(&err.to_string(), &endpoint.api_key)
            )
        })?;

    if !(200..300).contains(&status) {
        let detail = sanitize_provider_error(&truncate_snippet(&body_text, 280), &endpoint.api_key);
        return Err(if detail.is_empty() {
            format!("xAI image request failed (HTTP {status}).")
        } else {
            format!("xAI image request failed (HTTP {status}): {detail}")
        });
    }

    let parsed: Value = serde_json::from_str(&body_text)
        .map_err(|err| format!("Parse xAI image response JSON: {err}"))?;
    if let Some(encoded) = parsed.pointer("/data/0/b64_json").and_then(Value::as_str) {
        return STANDARD
            .decode(encoded.trim())
            .map_err(|err| format!("Decode xAI image base64 payload: {err}"));
    }
    let image_url = parsed
        .pointer("/data/0/url")
        .and_then(Value::as_str)
        .ok_or_else(|| "xAI image response did not include data[0].b64_json or data[0].url".to_owned())?;
    if image_url.starts_with("data:") {
        return decode_data_uri(image_url);
    }
    validate_download_url(image_url)?;
    let mut img_response = agent.get(image_url).call().map_err(|err| {
        format!(
            "Download generated xAI image: {}",
            sanitize_provider_error(&err.to_string(), &endpoint.api_key)
        )
    })?;
    let img_status = img_response.status().as_u16();
    if !(200..300).contains(&img_status) {
        return Err(format!(
            "Download generated xAI image failed (HTTP {img_status})."
        ));
    }
    img_response
        .body_mut()
        .with_config()
        .limit(MAX_IMAGE_DOWNLOAD_BYTES)
        .read_to_vec()
        .map_err(|err| {
            format!(
                "Read generated xAI image bytes: {}",
                sanitize_provider_error(&err.to_string(), &endpoint.api_key)
            )
        })
}

fn call_fal_provider(
    agent: &ureq::Agent,
    endpoint: &GenerationEndpoint,
    prompt: &str,
    negative_prompt: Option<&str>,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    let url = format!(
        "{}/{}",
        endpoint.endpoint_base.trim_end_matches('/'),
        endpoint.model.trim_start_matches('/')
    );
    let mut payload = json!({
        "prompt": prompt,
        "image_size": { "width": width, "height": height },
        "num_images": 1
    });
    if let Some(neg) = negative_prompt.map(str::trim).filter(|value| !value.is_empty()) {
        payload["negative_prompt"] = json!(neg);
    }

    let mut response = agent
        .post(&url)
        .header("Authorization", &format!("Key {}", endpoint.api_key))
        .header("Accept", "application/json")
        .send_json(payload)
        .map_err(|err| {
            format!(
                "fal.ai request failed: {}",
                sanitize_provider_error(&err.to_string(), &endpoint.api_key)
            )
        })?;

    let status = response.status().as_u16();
    let body_text = response
        .body_mut()
        .with_config()
        .limit(MAX_JSON_RESPONSE_BYTES)
        .read_to_string()
        .map_err(|err| {
            format!(
                "Read fal.ai response: {}",
                sanitize_provider_error(&err.to_string(), &endpoint.api_key)
            )
        })?;

    if !(200..300).contains(&status) {
        let detail = sanitize_provider_error(&truncate_snippet(&body_text, 280), &endpoint.api_key);
        return Err(if detail.is_empty() {
            format!("fal.ai request failed (HTTP {status}).")
        } else {
            format!("fal.ai request failed (HTTP {status}): {detail}")
        });
    }

    let parsed: Value = serde_json::from_str(&body_text)
        .map_err(|err| format!("Parse fal.ai response JSON: {err}"))?;
    let image_url = parsed
        .pointer("/images/0/url")
        .and_then(Value::as_str)
        .ok_or_else(|| "fal.ai response did not include images[0].url".to_owned())?;

    if image_url.starts_with("data:") {
        return decode_data_uri(image_url);
    }

    validate_download_url(image_url)?;
    let mut img_response = agent.get(image_url).call().map_err(|err| {
        format!(
            "Download generated fal.ai image: {}",
            sanitize_provider_error(&err.to_string(), &endpoint.api_key)
        )
    })?;
    let img_status = img_response.status().as_u16();
    if !(200..300).contains(&img_status) {
        return Err(format!(
            "Download generated fal.ai image failed (HTTP {img_status})."
        ));
    }
    img_response
        .body_mut()
        .with_config()
        .limit(MAX_IMAGE_DOWNLOAD_BYTES)
        .read_to_vec()
        .map_err(|err| {
            format!(
                "Read generated fal.ai image bytes: {}",
                sanitize_provider_error(&err.to_string(), &endpoint.api_key)
            )
        })
}

fn call_gemini_provider(
    agent: &ureq::Agent,
    endpoint: &GenerationEndpoint,
    prompt: &str,
    negative_prompt: Option<&str>,
    aspect_ratio: &str,
) -> Result<Vec<u8>, String> {
    let model = endpoint.model.trim_start_matches('/');
    let legacy_imagen = model.starts_with("imagen-");
    let (url, payload) = if legacy_imagen {
        let mut parameters = json!({
            "sampleCount": 1,
            "aspectRatio": aspect_ratio
        });
        if let Some(neg) = negative_prompt.map(str::trim).filter(|value| !value.is_empty()) {
            parameters["negativePrompt"] = json!(neg);
        }
        (
            format!(
                "{}/v1beta/models/{model}:predict",
                endpoint.endpoint_base.trim_end_matches('/')
            ),
            json!({
                "instances": [{ "prompt": prompt }],
                "parameters": parameters
            }),
        )
    } else {
        let full_prompt = match negative_prompt.map(str::trim).filter(|value| !value.is_empty()) {
            Some(neg) => format!("{prompt}\n\nAvoid: {neg}"),
            None => prompt.to_owned(),
        };
        (
            format!(
                "{}/v1beta/models/{model}:generateContent",
                endpoint.endpoint_base.trim_end_matches('/')
            ),
            json!({
                "contents": [{ "role": "user", "parts": [{ "text": full_prompt }] }],
                "generationConfig": {
                    "responseModalities": ["IMAGE"],
                    "imageConfig": { "aspectRatio": aspect_ratio }
                }
            }),
        )
    };

    let mut response = agent
        .post(&url)
        .header("x-goog-api-key", &endpoint.api_key)
        .header("Accept", "application/json")
        .send_json(payload)
        .map_err(|err| {
            format!(
                "Gemini image request failed: {}",
                sanitize_provider_error(&err.to_string(), &endpoint.api_key)
            )
        })?;

    let status = response.status().as_u16();
    let body_text = response
        .body_mut()
        .with_config()
        .limit(MAX_JSON_RESPONSE_BYTES)
        .read_to_string()
        .map_err(|err| {
            format!(
                "Read Gemini image response: {}",
                sanitize_provider_error(&err.to_string(), &endpoint.api_key)
            )
        })?;

    if !(200..300).contains(&status) {
        let detail = sanitize_provider_error(&truncate_snippet(&body_text, 280), &endpoint.api_key);
        return Err(if detail.is_empty() {
            format!("Gemini image request failed (HTTP {status}).")
        } else {
            format!("Gemini image request failed (HTTP {status}): {detail}")
        });
    }

    let parsed: Value = serde_json::from_str(&body_text)
        .map_err(|err| format!("Parse Gemini image response JSON: {err}"))?;
    let encoded = if legacy_imagen {
        parsed
            .pointer("/predictions/0/bytesBase64Encoded")
            .or_else(|| parsed.pointer("/predictions/0/bytes_base64_encoded"))
            .and_then(Value::as_str)
    } else {
        parsed
            .pointer("/candidates/0/content/parts")
            .and_then(Value::as_array)
            .and_then(|parts| {
                parts.iter().find_map(|part| {
                    part.pointer("/inlineData/data")
                        .or_else(|| part.pointer("/inline_data/data"))
                        .and_then(Value::as_str)
                })
            })
    }
    .ok_or_else(|| {
        "Gemini image response did not include base64 image data".to_owned()
    })?;

    STANDARD
        .decode(encoded.trim())
        .map_err(|err| format!("Decode Gemini image base64 payload: {err}"))
}

fn decode_data_uri(uri: &str) -> Result<Vec<u8>, String> {
    let Some((meta, data)) = uri.split_once(',') else {
        return Err("Invalid data URI in image response".into());
    };
    if !meta.ends_with(";base64") {
        return Err("Only base64 data URIs are supported".into());
    }
    STANDARD
        .decode(data.trim())
        .map_err(|err| format!("Decode base64 data URI: {err}"))
}

fn validate_download_url(url: &str) -> Result<(), String> {
    let uri = url
        .parse::<ureq::http::Uri>()
        .map_err(|_| "Generated image URL is invalid".to_owned())?;
    let host = uri.host().unwrap_or_default();
    let allowed = match uri.scheme_str() {
        Some("https") => !host.is_empty(),
        Some("http") => matches!(host, "127.0.0.1" | "localhost" | "[::1]"),
        _ => false,
    };
    if !allowed {
        return Err("Generated image URL must use HTTPS (or loopback HTTP in tests)".into());
    }
    Ok(())
}

fn sanitize_provider_error(raw: &str, api_key: &str) -> String {
    let without_exact = if !api_key.is_empty() {
        raw.replace(api_key, "[REDACTED]")
    } else {
        raw.to_owned()
    };
    crate::acp::redact_secrets(&without_exact)
}

fn truncate_snippet(raw: &str, max_chars: usize) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        collapsed
    } else {
        let mut out: String = collapsed.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

fn dimensions_for_aspect_ratio(aspect_ratio: &str) -> Result<(u32, u32), String> {
    match aspect_ratio {
        "1:1" => Ok((1024, 1024)),
        "4:3" => Ok((1024, 768)),
        "3:4" => Ok((768, 1024)),
        "16:9" => Ok((1280, 720)),
        "9:16" => Ok((720, 1280)),
        _ => Err("aspect_ratio must be one of 1:1, 4:3, 3:4, 16:9, or 9:16".into()),
    }
}

fn slugify_asset_name(subject: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in subject.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !slug.is_empty() && !last_dash {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 48 {
            break;
        }
    }
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "generated-asset".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn read_project_tokens_palette(proj_dir: &Path, theme: &str) -> CompiledAssetPalette {
    let Ok(tokens_path) = safe_path(proj_dir, Path::new("_system/tokens.css")) else {
        return CompiledAssetPalette::default();
    };
    let Ok(css) = fs::read_to_string(tokens_path) else {
        return CompiledAssetPalette::default();
    };
    extract_tokens_css_palette(&css, theme)
}

fn extract_tokens_css_palette(css: &str, theme: &str) -> CompiledAssetPalette {
    let stripped = strip_css_comments(css);
    let mut light = CompiledAssetPalette::default();
    let mut dark = CompiledAssetPalette::default();

    let mut rest = stripped.as_str();
    while let Some(open_idx) = rest.find('{') {
        let selector = rest[..open_idx].trim();
        let after_open = &rest[open_idx + 1..];
        let Some(close_idx) = after_open.find('}') else {
            break;
        };
        let block = &after_open[..close_idx];
        rest = &after_open[close_idx + 1..];

        let selector_lower = selector.to_ascii_lowercase();
        let is_dark_block = selector_lower.contains("dark");
        let target = if is_dark_block {
            &mut dark
        } else {
            &mut light
        };
        for decl in block.split(';') {
            let Some((prop, val)) = decl.split_once(':') else {
                continue;
            };
            let prop = prop.trim();
            let val = val.trim();
            if val.is_empty() {
                continue;
            }
            match prop {
                "--color-bg" => target.canvas_bg = Some(val.to_owned()),
                "--color-surface-1" => target.surface_1 = Some(val.to_owned()),
                "--color-text-primary" => target.text_primary = Some(val.to_owned()),
                "--color-accent" => target.accent = Some(val.to_owned()),
                _ => {}
            }
        }
    }

    if theme == "dark" {
        CompiledAssetPalette {
            canvas_bg: dark.canvas_bg.or(light.canvas_bg),
            surface_1: dark.surface_1.or(light.surface_1),
            text_primary: dark.text_primary.or(light.text_primary),
            accent: dark.accent.or(light.accent),
        }
    } else {
        light
    }
}

fn strip_css_comments(css: &str) -> String {
    let mut out = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some(end) = after.find("*/") {
            rest = &after[end + 2..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn read_guidelines_cue(proj_dir: &Path) -> Option<String> {
    let raw = safe_path(proj_dir, Path::new("guidelines.md"))
        .ok()
        .and_then(|path| fs::read_to_string(path).ok())
        .or_else(|| crate::schema::read_design_md(proj_dir).ok().flatten())?;
    let mut parts = Vec::new();
    let mut total_chars = 0usize;
    for line in raw.lines() {
        let cleaned = line
            .trim()
            .trim_start_matches('#')
            .trim_start_matches(['-', '*', '>', ' '])
            .replace('`', "");
        let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
        if collapsed.len() < 4 {
            continue;
        }
        let next_len = total_chars + collapsed.len() + usize::from(!parts.is_empty()) * 2;
        if next_len > 180 && !parts.is_empty() {
            break;
        }
        parts.push(collapsed);
        total_chars = next_len;
        if total_chars >= 150 {
            break;
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(truncate_snippet(&parts.join("; "), 180))
    }
}

fn push_unique_canon(roots: &mut Vec<std::path::PathBuf>, candidate: &Path) {
    if let Ok(canon) = fs::canonicalize(candidate) {
        if !roots.iter().any(|existing| existing == &canon) {
            roots.push(canon);
        }
    }
}

fn collect_external_asset_roots_with(
    env_allowed_roots: Option<&str>,
    home: &Path,
) -> Vec<std::path::PathBuf> {
    let mut roots = Vec::new();
    if let Some(raw) = env_allowed_roots {
        for dir in crate::frame_server::parse_colon_separated_roots(raw, home) {
            push_unique_canon(&mut roots, &dir);
        }
    }
    roots
}

fn allowed_external_asset_roots() -> Vec<std::path::PathBuf> {
    let home = paths::user_home();
    let env_allowed_roots = std::env::var("LANE_ALLOWED_ASSET_ROOTS").ok();
    collect_external_asset_roots_with(env_allowed_roots.as_deref(), &home)
}

fn read_reference(proj_dir: &Path, source_path: &str) -> Result<DynamicImage, String> {
    let path = if Path::new(source_path).is_absolute() {
        let candidate = fs::canonicalize(source_path)
            .map_err(|_| format!("Reference is not a file: {source_path}"))?;
        let allowed = allowed_external_asset_roots()
            .iter()
            .any(|root| candidate.starts_with(root));
        if !allowed {
            return Err(
                "source_path must be inside references/, assets/, or a permitted generated-asset directory"
                    .into(),
            );
        }
        candidate
    } else {
        let mut parts = source_path.split('/');
        if !matches!(parts.next(), Some("references" | "assets"))
            || !source_path.contains('/')
            || source_path.contains('\\')
            || parts.any(|part| matches!(part, "" | "." | ".."))
        {
            return Err("source_path must be a file inside references/ or assets/".into());
        }
        safe_path(proj_dir, Path::new(source_path))?
    };
    if !path.is_file() {
        return Err(format!("Reference is not a file: {source_path}"));
    }
    ImageReader::open(path)
        .and_then(ImageReader::with_guessed_format)
        .map_err(|error| format!("Open reference {source_path}: {error}"))?
        .decode()
        .map_err(|error| format!("Decode reference {source_path}: {error}"))
}

fn resolve_studio_cutout_script(
    home: &Path,
    env_lane_root: Option<&str>,
    exe_path: Option<&Path>,
    cwd: Option<&Path>,
) -> Option<std::path::PathBuf> {
    let mut candidates = vec![home.join(".local/share/lane/studio_cutout.py")];
    if let Some(raw) = env_lane_root.map(str::trim).filter(|s| !s.is_empty()) {
        candidates.push(paths::expand_home(raw, home).join("scripts/studio_cutout.py"));
    }
    for dir in crate::frame_server::bundled_resource_dirs(exe_path) {
        candidates.push(dir.join("scripts/studio_cutout.py"));
    }
    if let Some(dir) = cwd {
        candidates.push(dir.join("scripts/studio_cutout.py"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn find_studio_cutout_runner() -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    let home = paths::user_home();
    let venv = home.join(".local/share/lane/vision-venv");
    let python = if cfg!(windows) {
        venv.join("Scripts").join("python.exe")
    } else {
        venv.join("bin").join("python")
    };
    if !python.is_file() {
        return None;
    }
    let env_lane_root = std::env::var("LANE_ROOT").ok();
    let exe_path = std::env::current_exe().ok();
    let cwd = std::env::current_dir().ok();
    let script = resolve_studio_cutout_script(
        &home,
        env_lane_root.as_deref(),
        exe_path.as_deref(),
        cwd.as_deref(),
    )?;
    Some((python, script))
}

fn run_studio_cutout_tool(image: &mut RgbaImage, upscale: u32, upscale_only: bool) -> bool {
    use std::process::Command;

    let (w, h) = image.dimensions();
    // Skip tiny synthetic fixtures (unit tests) so they stay instant & deterministic.
    if w < 128 || h < 128 {
        return false;
    }
    let Some((python, script)) = find_studio_cutout_runner() else {
        return false;
    };
    let tools_dir = std::env::temp_dir().join("lane-studio-cutout");
    if fs::create_dir_all(&tools_dir).is_err() {
        return false;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_in = tools_dir.join(format!("in-{stamp}.png"));
    let tmp_out = tools_dir.join(format!("out-{stamp}.png"));
    let cleanup = || {
        let _ = fs::remove_file(&tmp_in);
        let _ = fs::remove_file(&tmp_out);
    };
    if save_png(&tmp_in, image).is_err() {
        cleanup();
        return false;
    }
    let mut cmd = Command::new(&python);
    paths::apply_no_window(&mut cmd);
    cmd.arg(&script)
        .arg(&tmp_in)
        .arg(&tmp_out)
        .arg("--upscale")
        .arg(upscale.to_string());
    if upscale_only {
        cmd.arg("--upscale-only");
    }
    let status = cmd.output();
    if !status.is_ok_and(|o| o.status.success()) || !tmp_out.is_file() {
        cleanup();
        return false;
    }
    let decoded = ImageReader::open(&tmp_out)
        .and_then(ImageReader::with_guessed_format)
        .ok()
        .and_then(|r| r.decode().ok())
        .map(DynamicImage::into_rgba8);
    cleanup();
    let Some(result) = decoded else {
        return false;
    };
    if !upscale_only {
        let (rw, rh) = result.dimensions();
        let total = f64::from(rw) * f64::from(rh);
        let opaque = result.pixels().filter(|p| p[3] >= 128).count() as f64;
        let ratio = opaque / total.max(1.0);
        if !(0.02..=0.985).contains(&ratio) {
            return false;
        }
    }
    *image = result;
    true
}

fn try_studio_birefnet_cutout(image: &mut RgbaImage, upscale: u32) -> bool {
    run_studio_cutout_tool(image, upscale, false)
}

fn try_studio_upscale_only(image: &mut RgbaImage, upscale: u32) -> bool {
    run_studio_cutout_tool(image, upscale, true)
}

#[cfg(target_os = "macos")]
fn try_macos_vision_cutout(image: &mut RgbaImage, border: Option<Rgb>) -> bool {
    use std::process::Command;

    let (w, h) = image.dimensions();
    // Skip tiny synthetic fixtures (unit tests) so they stay instant & deterministic.
    if w < 128 || h < 128 {
        return false;
    }

    const VISION_SWIFT: &str = r#"import Foundation
import Vision
import CoreImage
import AppKit

guard CommandLine.arguments.count == 3 else { exit(2) }
let inputURL = URL(fileURLWithPath: CommandLine.arguments[1])
let outputURL = URL(fileURLWithPath: CommandLine.arguments[2])

guard let ciInput = CIImage(contentsOf: inputURL) else { exit(3) }
let request = VNGenerateForegroundInstanceMaskRequest()
let handler = VNImageRequestHandler(ciImage: ciInput, options: [:])
do {
  try handler.perform([request])
  guard let obs = request.results?.first else { exit(4) }
  let masked = try obs.generateMaskedImage(
    ofInstances: obs.allInstances,
    from: handler,
    croppedToInstancesExtent: false
  )
  let ciOut = CIImage(cvPixelBuffer: masked)
  let context = CIContext(options: nil)
  guard let cg = context.createCGImage(ciOut, from: ciOut.extent) else { exit(5) }
  let rep = NSBitmapImageRep(cgImage: cg)
  guard let png = rep.representation(using: .png, properties: [:]) else { exit(6) }
  try png.write(to: outputURL)
} catch {
  exit(7)
}
"#;

    let tools_dir = paths::resolve_cache_root().join("agent-tools");
    if fs::create_dir_all(&tools_dir).is_err() {
        return false;
    }
    let bin_path = tools_dir.join("vision-cutout-v1");
    let src_path = tools_dir.join("vision-cutout-v1.swift");
    if !bin_path.is_file() {
        if fs::write(&src_path, VISION_SWIFT).is_err() {
            return false;
        }
        let compiled = Command::new("swiftc")
            .args(["-O", "-o"])
            .arg(&bin_path)
            .arg(&src_path)
            .output();
        if !compiled.is_ok_and(|o| o.status.success()) || !bin_path.is_file() {
            return false;
        }
    }

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_in = tools_dir.join(format!("cut-in-{stamp}.png"));
    let tmp_out = tools_dir.join(format!("cut-out-{stamp}.png"));
    let cleanup = || {
        let _ = fs::remove_file(&tmp_in);
        let _ = fs::remove_file(&tmp_out);
    };
    if save_png(&tmp_in, image).is_err() {
        cleanup();
        return false;
    }
    let status = Command::new(&bin_path).arg(&tmp_in).arg(&tmp_out).output();
    if !status.is_ok_and(|o| o.status.success()) || !tmp_out.is_file() {
        cleanup();
        return false;
    }
    let decoded = ImageReader::open(&tmp_out)
        .and_then(ImageReader::with_guessed_format)
        .ok()
        .and_then(|r| r.decode().ok())
        .map(DynamicImage::into_rgba8);
    cleanup();
    let Some(mut masked) = decoded else {
        return false;
    };
    if masked.dimensions() != (w, h) {
        return false;
    }
    let total = f64::from(w) * f64::from(h);
    let opaque = masked.pixels().filter(|p| p[3] >= 128).count() as f64;
    let ratio = opaque / total.max(1.0);
    if !(0.02..=0.985).contains(&ratio) {
        return false;
    }
    if let Some(bg) = border {
        defringe_edges(&mut masked, bg);
    }
    *image = masked;
    true
}

#[cfg(not(target_os = "macos"))]
fn try_macos_vision_cutout(_image: &mut RgbaImage, _border: Option<Rgb>) -> bool {
    false
}

#[cfg(target_os = "macos")]
fn defringe_edges(image: &mut RgbaImage, background: Rgb) {
    for pixel in image.pixels_mut() {
        let alpha = pixel[3];
        if alpha == 0 {
            *pixel = Rgba([0, 0, 0, 0]);
        } else if alpha < 245 {
            // Un-premultiply edge background bleed cleanly.
            let a = f64::from(alpha) / 255.0;
            if a < 0.14 {
                *pixel = Rgba([0, 0, 0, 0]);
                continue;
            }
            for c in 0..3 {
                let fg = (f64::from(pixel[c]) - (1.0 - a) * f64::from(background[c])) / a;
                pixel[c] = fg.clamp(0.0, 255.0).round() as u8;
            }
        }
    }
}

fn crop_box(
    req: &CropAssetRequest,
    (width, height): (u32, u32),
) -> Result<(u32, u32, u32, u32), String> {
    let values = [req.x, req.y, req.width, req.height];
    if !values.iter().all(|v| v.is_finite()) || req.width <= 0.0 || req.height <= 0.0 {
        return Err("Crop coordinates must be finite and dimensions must be positive".into());
    }
    let normalized = values.iter().all(|v| (0.0..=1.0).contains(v));
    let axis = |position: f64, size: f64, pixels: u32| {
        let bound = f64::from(pixels);
        let scale = if normalized { bound } else { 1.0 };
        let start = (position * scale).clamp(0.0, bound);
        let end = (position * scale + size * scale).clamp(0.0, bound);
        if start >= end {
            return Err("Crop box has no area inside the image".to_owned());
        }
        let snap_to_pixel = |value: f64| {
            let rounded = value.round();
            if (value - rounded).abs() <= value.max(1.0) * f64::EPSILON * 2.0 {
                rounded
            } else {
                value
            }
        };
        let first = snap_to_pixel(start).floor() as u32;
        let last = snap_to_pixel(end).ceil() as u32;
        if first >= last {
            return Err("Crop box has no area inside the image".to_owned());
        }
        Ok((first, last - first))
    };
    let (x, width) = axis(req.x, req.width, width)?;
    let (y, height) = axis(req.y, req.height, height)?;
    Ok((x, y, width, height))
}

fn visit_border(width: u32, height: u32, depth: u32, mut visit: impl FnMut(u32, u32)) {
    let left = depth.min(width);
    let right = width.saturating_sub(depth).max(left);
    let top = depth.min(height);
    let bottom = height.saturating_sub(depth).max(top);
    for y in (0..top).chain(bottom..height) {
        for x in 0..width {
            visit(x, y);
        }
    }
    for y in top..bottom {
        for x in (0..left).chain(right..width) {
            visit(x, y);
        }
    }
}

fn border_color(image: &impl GenericImageView<Pixel = Rgba<u8>>) -> Option<Rgb> {
    let mut channels = [[0_u32; 256]; 3];
    let mut count = 0;
    visit_border(image.width(), image.height(), 4, |x, y| {
        let [r, g, b, alpha] = image.get_pixel(x, y).0;
        if alpha >= 200 {
            for (histogram, channel) in channels.iter_mut().zip([r, g, b]) {
                histogram[usize::from(channel)] += 1;
            }
            count += 1;
        }
    });
    (count > 0).then(|| {
        channels.map(|histogram| {
            let mut seen = 0;
            histogram
                .iter()
                .position(|&frequency| {
                    seen += frequency;
                    seen > count / 2
                })
                .expect("a nonempty histogram has a median") as u8
        })
    })
}

fn color_distance_sq([r, g, b]: Rgb, [bg_r, bg_g, bg_b]: Rgb) -> f64 {
    let red_mean = (f64::from(r) + f64::from(bg_r)) * 0.5;
    let dr = f64::from(r) - f64::from(bg_r);
    let dg = f64::from(g) - f64::from(bg_g);
    let db = f64::from(b) - f64::from(bg_b);
    ((2.0 + red_mean / 256.0) * dr * dr
        + 4.0 * dg * dg
        + (2.0 + (255.0 - red_mean) / 256.0) * db * db)
        / 3.0
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Region {
    Foreground,
    BackgroundCandidate,
    Exterior,
}

fn adjacent_indices(index: usize, width: usize, height: usize) -> impl Iterator<Item = usize> {
    let x = index % width;
    let y = index / width;
    (y.saturating_sub(1)..=(y + 1).min(height - 1)).flat_map(move |row| {
        (x.saturating_sub(1)..=(x + 1).min(width - 1))
            .map(move |col| row * width + col)
            .filter(move |&neighbor| neighbor != index)
    })
}

fn remove_exterior(image: &mut RgbaImage, background: Rgb, tolerance: f64) {
    let hard_limit = tolerance * tolerance;
    let soft_limit = tolerance * 1.65;
    let width = image.width() as usize;
    let height = image.height() as usize;
    let mut regions: Vec<_> = image
        .pixels()
        .map(|pixel| {
            let [r, g, b, alpha] = pixel.0;
            if alpha < 16 || color_distance_sq([r, g, b], background) <= hard_limit {
                Region::BackgroundCandidate
            } else {
                Region::Foreground
            }
        })
        .collect();

    let mut queue = VecDeque::new();
    let enqueue = |index, regions: &mut [Region], queue: &mut VecDeque<usize>| {
        if regions[index] == Region::BackgroundCandidate {
            regions[index] = Region::Exterior;
            queue.push_back(index);
        }
    };
    visit_border(image.width(), image.height(), 1, |x, y| {
        enqueue(y as usize * width + x as usize, &mut regions, &mut queue);
    });
    while let Some(index) = queue.pop_front() {
        for neighbor in adjacent_indices(index, width, height) {
            enqueue(neighbor, &mut regions, &mut queue);
        }
    }

    for (index, pixel) in image.pixels_mut().enumerate() {
        match regions[index] {
            Region::Exterior => *pixel = Rgba([0; 4]),
            Region::Foreground => {
                let [r, g, b, alpha] = pixel.0;
                let distance = color_distance_sq([r, g, b], background);
                if distance < soft_limit * soft_limit
                    && adjacent_indices(index, width, height)
                        .any(|neighbor| regions[neighbor] == Region::Exterior)
                {
                    let t = (distance.sqrt() - tolerance) / (soft_limit - tolerance);
                    pixel[3] = (f64::from(alpha) * t * t * (3.0 - 2.0 * t)).round() as u8;
                }
            }
            Region::BackgroundCandidate => {}
        }
    }
}

fn trim_transparent(image: RgbaImage, pad: u32) -> RgbaImage {
    let (width, height) = image.dimensions();
    let mut left = width;
    let mut top = height;
    let mut right = 0;
    let mut bottom = 0;
    for (x, y, pixel) in image.enumerate_pixels() {
        if pixel[3] >= 8 {
            left = left.min(x);
            top = top.min(y);
            right = right.max(x + 1);
            bottom = bottom.max(y + 1);
        }
    }
    if right == 0 {
        return RgbaImage::new(1 + 2 * pad, 1 + 2 * pad);
    }
    if (left, top, right, bottom, pad) == (0, 0, width, height, 0) {
        return image;
    }
    let mut trimmed = RgbaImage::new(right - left + 2 * pad, bottom - top + 2 * pad);
    let source = image.as_raw();
    let target: &mut [u8] = trimmed.as_mut();
    let row_bytes = (right - left) as usize * 4;
    let stride = row_bytes + pad as usize * 8;
    for (row, y) in (top..bottom).enumerate() {
        let start = (y as usize * width as usize + left as usize) * 4;
        let dest = (row + pad as usize) * stride + pad as usize * 4;
        target[dest..dest + row_bytes].copy_from_slice(&source[start..start + row_bytes]);
    }
    trimmed
}

fn save_png(target: &Path, image: &RgbaImage) -> Result<(), String> {
    let assets = target.parent().expect("the target is inside assets/");
    fs::create_dir_all(assets).map_err(|error| format!("Create assets directory: {error}"))?;
    let mut temp = tempfile::NamedTempFile::new_in(assets)
        .map_err(|error| format!("Create temporary asset: {error}"))?;
    {
        let mut writer = BufWriter::new(temp.as_file_mut());
        PngEncoder::new(&mut writer)
            .write_image(
                image.as_raw(),
                image.width(),
                image.height(),
                image::ExtendedColorType::Rgba8,
            )
            .map_err(|error| format!("Encode asset PNG: {error}"))?;
        writer
            .flush()
            .map_err(|error| format!("Write asset PNG: {error}"))?;
    }
    temp.persist(target)
        .map_err(|error| format!("Save asset PNG: {error}"))?;
    Ok(())
}

struct PaletteColor {
    rgb: Rgb,
    count: u32,
    luminance: f64,
    contrast: f64,
    distance_sq: f64,
}

fn sample_colors(image: &DynamicImage) -> Vec<(Rgb, u32)> {
    #[derive(Clone, Default)]
    struct Bucket {
        count: u32,
        sums: [u32; 3],
    }

    let (width, height) = image.dimensions();
    let cols = width.min(128);
    let rows = height.min(128);
    let sample_at = |index, samples, size| {
        ((2 * u64::from(index) + 1) * u64::from(size) / (2 * u64::from(samples))) as u32
    };
    let mut buckets = vec![Bucket::default(); 4096];
    for row in 0..rows {
        let y = sample_at(row, rows, height);
        for col in 0..cols {
            let x = sample_at(col, cols, width);
            let [r, g, b, alpha] = image.get_pixel(x, y).0;
            if alpha >= 200 {
                let key =
                    (usize::from(r >> 4) << 8) | (usize::from(g >> 4) << 4) | usize::from(b >> 4);
                let bucket = &mut buckets[key];
                bucket.count += 1;
                for (sum, channel) in bucket.sums.iter_mut().zip([r, g, b]) {
                    *sum += u32::from(channel);
                }
            }
        }
    }
    buckets
        .into_iter()
        .filter(|bucket| bucket.count > 0)
        .map(|bucket| {
            let count = bucket.count;
            (
                bucket.sums.map(|sum| ((sum + count / 2) / count) as u8),
                count,
            )
        })
        .collect()
}

fn luminance(rgb: Rgb) -> f64 {
    let [r, g, b] = rgb.map(|value| {
        let value = f64::from(value) / 255.0;
        if value <= 0.04045 {
            value / 12.92
        } else {
            ((value + 0.055) / 1.055).powf(2.4)
        }
    });
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

fn chroma([r, g, b]: Rgb) -> u8 {
    r.max(g).max(b) - r.min(g).min(b)
}

fn saturation([r, g, b]: Rgb) -> f64 {
    f64::from(chroma([r, g, b])) / f64::from(r.max(g).max(b).max(1))
}

fn blend(from: Rgb, to: Rgb, amount: f64) -> Rgb {
    std::array::from_fn(|index| {
        (f64::from(from[index]) * (1.0 - amount) + f64::from(to[index]) * amount).round() as u8
    })
}

fn hex([r, g, b]: Rgb) -> String {
    format!("#{r:02X}{g:02X}{b:02X}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};
    use std::fs;

    fn fixture(image: &RgbaImage) -> tempfile::TempDir {
        let project = tempfile::tempdir().unwrap();
        fs::create_dir(project.path().join("references")).unwrap();
        image
            .save(project.path().join("references/input.png"))
            .unwrap();
        project
    }

    fn request() -> CropAssetRequest {
        CropAssetRequest {
            source_path: "references/input.png".into(),
            out_name: "crop".into(),
            x: 0.0,
            y: 0.0,
            width: 1.0,
            height: 1.0,
            cutout: false,
            trim: false,
            tolerance: None,
            pad: None,
            upscale: None,
        }
    }

    #[test]
    fn cutout_preserves_a_background_colored_highlight_inside_a_ring() {
        let background = Rgba([240, 240, 240, 255]);
        let project = fixture(&RgbaImage::from_fn(21, 21, |x, y| {
            let radius_squared = x.abs_diff(10).pow(2) + y.abs_diff(10).pow(2);
            if (16..=49).contains(&radius_squared) {
                Rgba([32, 32, 32, 255])
            } else {
                background
            }
        }));
        let crop = crop_reference_asset(
            project.path(),
            &CropAssetRequest {
                cutout: true,
                ..request()
            },
        )
        .unwrap();
        assert_eq!(crop.border_hex, "#F0F0F0");
        let image = image::open(project.path().join(crop.path))
            .unwrap()
            .into_rgba8();
        assert_eq!(image.get_pixel(0, 0)[3], 0);
        assert_eq!(image.get_pixel(10, 10), &background);
        assert_eq!(image.get_pixel(15, 10)[3], 255);
    }

    #[test]
    fn cutout_follows_diagonal_background_and_feathers_only_adjacent_pixels() {
        let project = fixture(&RgbaImage::from_fn(21, 21, |x, y| {
            if !(5..16).contains(&x) || !(5..16).contains(&y) || (x == y && x <= 9) {
                Rgba([240, 240, 240, 255])
            } else if (x == 5 || x == 6) && y == 13 {
                Rgba([218, 218, 218, 255])
            } else {
                Rgba([32, 32, 32, 255])
            }
        }));
        let crop = crop_reference_asset(
            project.path(),
            &CropAssetRequest {
                cutout: true,
                ..request()
            },
        )
        .unwrap();
        let image = image::open(project.path().join(crop.path))
            .unwrap()
            .into_rgba8();
        assert_eq!(image.get_pixel(9, 9)[3], 0);
        assert!((1..255).contains(&image.get_pixel(5, 13)[3]));
        assert_eq!(image.get_pixel(6, 13)[3], 255);
    }

    #[test]
    fn crop_accepts_normalized_and_clamped_pixel_coordinates() {
        let project = fixture(&RgbaImage::from_fn(12, 10, |x, y| {
            Rgba([x as u8, y as u8, 0, 255])
        }));
        let normalized = crop_reference_asset(
            project.path(),
            &CropAssetRequest {
                x: 0.25,
                y: 0.2,
                width: 0.5,
                height: 0.4,
                ..request()
            },
        )
        .unwrap();
        assert_eq!((normalized.width, normalized.height), (6, 4));
        let image = image::open(project.path().join(normalized.path))
            .unwrap()
            .into_rgba8();
        assert_eq!(image.get_pixel(0, 0).0, [3, 2, 0, 255]);
        assert_eq!(image.get_pixel(5, 3).0, [8, 5, 0, 255]);

        let pixels = crop_reference_asset(
            project.path(),
            &CropAssetRequest {
                out_name: "pixels.png".into(),
                x: -2.0,
                y: 3.0,
                width: 5.0,
                height: 25.0,
                ..request()
            },
        )
        .unwrap();
        assert_eq!((pixels.width, pixels.height), (3, 7));
        assert_eq!(pixels.html_src, "../assets/pixels.png");
        let image = image::open(project.path().join(pixels.path))
            .unwrap()
            .into_rgba8();
        assert_eq!(image.get_pixel(2, 6).0, [2, 9, 0, 255]);

        for (x, width) in [(12.0, 2.0), (-2.0, 2.0), (0.0, 0.0), (0.0, f64::NAN)] {
            assert!(crop_reference_asset(
                project.path(),
                &CropAssetRequest {
                    x,
                    width,
                    ..request()
                }
            )
            .is_err());
        }
    }

    #[test]
    fn trim_respects_the_alpha_threshold_and_adds_transparent_padding() {
        let project = fixture(&RgbaImage::from_fn(12, 10, |x, y| {
            let alpha = match (x, y) {
                (4..=7, 3..=6) => 255,
                (8, 6) => 8,
                _ => 7,
            };
            Rgba([40, 48, 56, alpha])
        }));
        let trimmed = crop_reference_asset(
            project.path(),
            &CropAssetRequest {
                trim: true,
                ..request()
            },
        )
        .unwrap();
        assert_eq!((trimmed.width, trimmed.height), (13, 12));
        let image = image::open(project.path().join(trimmed.path))
            .unwrap()
            .into_rgba8();
        assert_eq!(image.get_pixel(3, 4)[3], 0);
        assert_eq!(image.get_pixel(8, 7)[3], 8);
        assert_eq!(image.get_pixel(9, 7)[3], 0);
    }

    #[test]
    fn rejects_paths_and_output_names_outside_asset_directories() {
        let project = fixture(&RgbaImage::from_pixel(2, 2, Rgba([255; 4])));
        for source_path in [
            "../input.png",
            "/references/input.png",
            "references/../references/input.png",
            "references/./input.png",
            "pages/input.png",
            "references",
        ] {
            assert!(
                extract_reference_palette(project.path(), source_path).is_err(),
                "{source_path}"
            );
            assert!(
                crop_reference_asset(
                    project.path(),
                    &CropAssetRequest {
                        source_path: source_path.into(),
                        ..request()
                    }
                )
                .is_err(),
                "{source_path}"
            );
        }
        for out_name in [
            "",
            "..",
            "../crop",
            "sub/crop.png",
            "/crop.png",
            "crop\\out",
            ".png",
        ] {
            assert!(
                crop_reference_asset(
                    project.path(),
                    &CropAssetRequest {
                        out_name: out_name.into(),
                        ..request()
                    }
                )
                .is_err(),
                "{out_name}"
            );
        }
        assert!(!project.path().join("assets").exists());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_to_images_and_output_directories_outside_the_project() {
        use std::os::unix::fs::symlink;

        let project = fixture(&RgbaImage::from_pixel(2, 2, Rgba([255; 4])));
        let outside = fixture(&RgbaImage::from_pixel(2, 2, Rgba([42; 4])));
        symlink(
            outside.path().join("references/input.png"),
            project.path().join("references/link.png"),
        )
        .unwrap();
        assert!(extract_reference_palette(project.path(), "references/link.png").is_err());
        symlink(outside.path(), project.path().join("assets")).unwrap();
        assert!(crop_reference_asset(project.path(), &request()).is_err());
        assert!(!outside.path().join("crop.png").exists());
    }

    #[test]
    fn palette_extracts_canvas_surface_ink_and_accent_in_both_themes() {
        for (theme, canvas, surface, ink, muted) in [
            ("light", [248; 3], [224; 3], [25; 3], [105; 3]),
            ("dark", [24; 3], [48; 3], [240; 3], [145; 3]),
        ] {
            let accent = [23, 160, 219];
            let project = fixture(&RgbaImage::from_fn(64, 48, |x, y| {
                let [r, g, b] = match (x, y) {
                    (8..=55, 8..=20) => surface,
                    (8..=15, 22..=31) => ink,
                    (18..=25, 22..=31) => muted,
                    (30..=47, 22..=37) => accent,
                    _ => canvas,
                };
                Rgba([r, g, b, 255])
            }));
            let palette =
                extract_reference_palette(project.path(), "references/input.png").unwrap();
            let hex = |[r, g, b]: [u8; 3]| format!("#{r:02X}{g:02X}{b:02X}");
            assert_eq!(palette.theme, theme);
            assert_eq!(palette.canvas_bg, hex(canvas));
            assert_eq!(palette.surface_1, hex(surface));
            assert_eq!(palette.text_primary, hex(ink));
            assert_eq!(palette.text_muted, hex(muted));
            assert_eq!(palette.accent_candidate, hex(accent));
            assert_eq!((palette.width, palette.height), (64, 48));
        }
    }

    fn png_bytes(image: &RgbaImage) -> Vec<u8> {
        let mut bytes = Vec::new();
        PngEncoder::new(&mut bytes)
            .write_image(
                image.as_raw(),
                image.width(),
                image.height(),
                image::ExtendedColorType::Rgba8,
            )
            .unwrap();
        bytes
    }

    #[test]
    fn compile_asset_prompt_uses_tokens_guidelines_and_reference_offline() {
        let project = fixture(&RgbaImage::from_fn(40, 40, |x, y| {
            if (10..30).contains(&x) && (10..30).contains(&y) {
                Rgba([34, 120, 238, 255])
            } else {
                Rgba([244, 245, 247, 255])
            }
        }));
        fs::create_dir_all(project.path().join("_system")).unwrap();
        fs::write(
            project.path().join("_system/tokens.css"),
            r#"
:root {
  --color-bg: #F8F9FA;
  --color-surface-1: #FFFFFF;
  --color-text-primary: #111418;
  --color-accent: #2563EB;
}
[data-theme="dark"] {
  --color-bg: #0E1014;
  --color-surface-1: #171A21;
  --color-text-primary: #F3F4F6;
  --color-accent: #60A5FA;
}
"#,
        )
        .unwrap();
        fs::write(
            project.path().join("guidelines.md"),
            "# Editorial Minimal\n- Calm monochrome surfaces with tactile precision.\n",
        )
        .unwrap();

        let settings = LaneSettings::default();
        let compiled = compile_asset_prompt_with_settings(
            project.path(),
            &CompileAssetPromptRequest {
                subject: "Ceramic espresso cup on slate tray".into(),
                style: Some("product-photo".into()),
                aspect_ratio: Some("16:9".into()),
                background: Some("transparent".into()),
                theme: Some("dark".into()),
                source_path: Some("references/input.png".into()),
                notes: Some("Soft rim highlight on the handle".into()),
            },
            &settings,
        )
        .unwrap();

        assert_eq!(compiled.aspect_ratio, "16:9");
        assert_eq!((compiled.width, compiled.height), (1280, 720));
        assert_eq!(compiled.theme, "dark");
        assert_eq!(
            compiled.suggested_out_name,
            "ceramic-espresso-cup-on-slate-tray"
        );
        assert_eq!(compiled.palette.canvas_bg.as_deref(), Some("#0E1014"));
        assert_eq!(compiled.palette.accent.as_deref(), Some("#60A5FA"));
        assert_eq!(compiled.configured_provider, "none");
        assert!(!compiled.ready_for_generation);
        assert!(compiled.prompt.contains("Ceramic espresso cup"));
        assert!(compiled.prompt.contains("cutout extraction"));
        assert!(compiled.prompt.contains("#60A5FA"));
        assert!(compiled.prompt.contains("Calm monochrome surfaces"));
        assert!(compiled.prompt.contains("Soft rim highlight"));
        assert!(compiled.prompt.contains("No embedded text"));
        assert!(compiled.negative_prompt.contains("watermark"));

        let fal_settings = LaneSettings {
            ai_asset_provider: "fal".into(),
            fal_api_key: "fal_secret_123456".into(),
            ..LaneSettings::default()
        };
        let ready = compile_asset_prompt_with_settings(
            project.path(),
            &CompileAssetPromptRequest {
                subject: "App icon".into(),
                ..Default::default()
            },
            &fal_settings,
        )
        .unwrap();
        assert_eq!(ready.configured_provider, "fal");
        assert!(ready.ready_for_generation);
        assert_eq!((ready.width, ready.height), (1024, 1024));
    }

    #[test]
    fn generate_asset_returns_clear_error_when_unconfigured() {
        let settings = LaneSettings::default();
        let err = resolve_generation_endpoint(&settings, None).unwrap_err();
        assert!(err.contains("compile_asset_prompt"), "{err}");
        assert!(err.contains("Settings, AI Assets"), "{err}");

        let missing_fal_key = LaneSettings {
            ai_asset_provider: "fal".into(),
            ..LaneSettings::default()
        };
        let err = resolve_generation_endpoint(&missing_fal_key, None).unwrap_err();
        assert!(err.contains("fal.ai"), "{err}");
        assert!(err.contains("Settings, AI Assets"), "{err}");

        let missing_gemini_key = LaneSettings {
            ai_asset_provider: "gemini".into(),
            ..LaneSettings::default()
        };
        let err = resolve_generation_endpoint(&missing_gemini_key, None).unwrap_err();
        assert!(err.contains("Gemini"), "{err}");
        assert!(err.contains("Settings, AI Assets"), "{err}");

        let missing_xai_key = LaneSettings {
            ai_asset_provider: "xai".into(),
            ..LaneSettings::default()
        };
        let err = resolve_generation_endpoint(&missing_xai_key, None).unwrap_err();
        assert!(err.contains("xAI"), "{err}");
        assert!(err.contains("Settings, AI Assets"), "{err}");
    }

    #[test]
    fn compiled_assets_report_saved_provider_and_generation_honors_override() {
        let project = tempfile::tempdir().unwrap();
        let prompt = CompileAssetPromptRequest {
            subject: "Studio lamp".into(),
            ..Default::default()
        };
        let settings = LaneSettings {
            ai_asset_provider: "fal".into(),
            fal_api_key: "  ".into(),
            gemini_api_key: "gemini-test-key".into(),
            gemini_model: "imagen-3.0-generate-002".into(),
            ..Default::default()
        };

        let offline = compile_asset_prompt_with_settings(project.path(), &prompt, &settings).unwrap();
        assert_eq!(offline.configured_provider, "fal");
        assert!(!offline.ready_for_generation);
        assert!(resolve_generation_endpoint(&settings, None).is_err());

        let override_endpoint = resolve_generation_endpoint(&settings, Some(" gemini ")).unwrap();
        assert_eq!(override_endpoint.provider, "gemini");
        assert_eq!(override_endpoint.model, "imagen-3.0-generate-002");

        let settings = LaneSettings {
            ai_asset_provider: "gemini".into(),
            ..settings
        };
        let ready = compile_asset_prompt_with_settings(project.path(), &prompt, &settings).unwrap();
        assert_eq!(ready.configured_provider, "gemini");
        assert!(ready.ready_for_generation);
        assert_eq!(
            resolve_generation_endpoint(&settings, Some(" ")).unwrap().model,
            override_endpoint.model
        );

        let settings = LaneSettings {
            gemini_model: "model with spaces".into(),
            ..settings
        };
        let offline = compile_asset_prompt_with_settings(project.path(), &prompt, &settings).unwrap();
        assert!(resolve_generation_endpoint(&settings, None).is_err());
        assert!(!offline.ready_for_generation, "unusable model reported as ready");
    }

    #[test]
    fn generate_asset_redacts_api_key_on_upstream_http_error() {
        let project = tempfile::tempdir().unwrap();
        let secret = "fal_live_supersecret_key_987654321";
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.server_addr());
        let secret_copy = secret.to_owned();
        let handle = std::thread::spawn(move || {
            let req = server.recv().unwrap();
            let resp = tiny_http::Response::from_string(format!(
                r#"{{"error":"Unauthorized for key {secret_copy}"}}"#
            ))
            .with_status_code(401);
            let _ = req.respond(resp);
        });

        let err = generate_asset_with_endpoint(
            project.path(),
            &GenerateAssetRequest {
                prompt: "Minimal watch render".into(),
                out_name: "watch".into(),
                negative_prompt: None,
                aspect_ratio: Some("1:1".into()),
                provider: Some("fal".into()),
                source_image: None,
                cutout: false,
                tolerance: None,
                trim: false,
                pad: None,
            },
            &GenerationEndpoint {
                provider: "fal".into(),
                api_key: secret.into(),
                model: DEFAULT_FAL_MODEL.into(),
                endpoint_base: base,
            },
        )
        .unwrap_err();
        handle.join().unwrap();

        assert!(err.contains("HTTP 401"), "{err}");
        assert!(!err.contains(secret), "API key leaked in error: {err}");
        assert!(err.contains("[REDACTED]"), "{err}");
    }

    #[test]
    fn generate_asset_fal_mock_end_to_end_with_cutout_and_trim() {
        let project = tempfile::tempdir().unwrap();
        fs::create_dir(project.path().join("assets")).unwrap();
        RgbaImage::from_pixel(4, 4, Rgba([0, 0, 0, 255]))
            .save(project.path().join("assets/hero-mark.png"))
            .unwrap();
        let secret = "fal_test_key_abcdef123456";
        let img = RgbaImage::from_fn(24, 24, |x, y| {
            if (6..18).contains(&x) && (6..18).contains(&y) {
                Rgba([28, 92, 224, 255])
            } else {
                Rgba([242, 242, 242, 255])
            }
        });
        let png = png_bytes(&img);

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.server_addr());
        let img_url = format!("{base}/files/out.png");
        let handle = std::thread::spawn(move || {
            let mut req1 = server.recv().unwrap();
            assert_eq!(req1.url(), "/fal-ai/nano-banana-2");
            let auth = req1
                .headers()
                .iter()
                .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("authorization"))
                .map(|h| h.value.as_str().to_owned());
            assert_eq!(auth.as_deref(), Some("Key fal_test_key_abcdef123456"));
            let mut body = String::new();
            req1.as_reader().read_to_string(&mut body).unwrap();
            let payload: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(payload["prompt"], "Blue geometric mark");
            assert_eq!(payload["image_size"]["width"], 1024);
            assert_eq!(payload["image_size"]["height"], 768);
            let resp1 =
                tiny_http::Response::from_string(json!({ "images": [{ "url": img_url }] }).to_string());
            let _ = req1.respond(resp1);

            let req2 = server.recv().unwrap();
            assert_eq!(req2.url(), "/files/out.png");
            let resp2 = tiny_http::Response::from_data(png);
            let _ = req2.respond(resp2);
        });

        let result = generate_asset_with_endpoint(
            project.path(),
            &GenerateAssetRequest {
                prompt: "Blue geometric mark".into(),
                out_name: "hero-mark".into(),
                negative_prompt: Some("text".into()),
                aspect_ratio: Some("4:3".into()),
                provider: Some("fal".into()),
                source_image: None,
                cutout: true,
                tolerance: Some(24.0),
                trim: true,
                pad: Some(2),
            },
            &GenerationEndpoint {
                provider: "fal".into(),
                api_key: secret.into(),
                model: DEFAULT_FAL_MODEL.into(),
                endpoint_base: base,
            },
        )
        .unwrap();
        handle.join().unwrap();

        assert_eq!(result.path, "assets/hero-mark.png");
        assert_eq!(result.html_src, "../assets/hero-mark.png");
        assert_eq!(result.provider, "fal");
        assert_eq!(result.model, DEFAULT_FAL_MODEL);
        assert_eq!((result.width, result.height), (16, 16));
        let saved = image::open(project.path().join(&result.path))
            .unwrap()
            .into_rgba8();
        assert_eq!(saved.get_pixel(0, 0)[3], 0);
        assert_eq!(saved.get_pixel(8, 8).0, [28, 92, 224, 255]);
    }

    #[test]
    fn generate_asset_preserves_published_png_on_invalid_provider_image() {
        let project = tempfile::tempdir().unwrap();
        let assets = project.path().join("assets");
        fs::create_dir(&assets).unwrap();
        let target = assets.join("watch.png");
        let original = png_bytes(&RgbaImage::from_pixel(4, 4, Rgba([0, 0, 0, 255])));
        fs::write(&target, &original).unwrap();

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.server_addr());
        let handle = std::thread::spawn(move || {
            let request = server.recv().unwrap();
            let invalid_image = STANDARD.encode(b"invalid PNG");
            let response = json!({
                "images": [{ "url": format!("data:image/png;base64,{invalid_image}") }]
            });
            request
                .respond(tiny_http::Response::from_string(response.to_string()))
                .unwrap();
        });
        let result = generate_asset_with_endpoint(
            project.path(),
            &GenerateAssetRequest {
                prompt: "Studio watch".into(),
                out_name: "watch".into(),
                negative_prompt: None,
                aspect_ratio: None,
                provider: None,
                source_image: None,
                cutout: false,
                tolerance: None,
                trim: false,
                pad: None,
            },
            &GenerationEndpoint {
                provider: "fal".into(),
                api_key: "fal-test-key".into(),
                model: DEFAULT_FAL_MODEL.into(),
                endpoint_base: base,
            },
        );
        handle.join().unwrap();

        assert!(result.unwrap_err().contains("Decode generated image"));
        assert_eq!(fs::read(target).unwrap(), original);
        assert_eq!(fs::read_dir(assets).unwrap().count(), 1);
    }

    #[test]
    fn generate_asset_gemini_mock_end_to_end() {
        let project = tempfile::tempdir().unwrap();
        let secret = "AIzaSyMockGeminiKey123456789";
        let img = RgbaImage::from_pixel(16, 12, Rgba([220, 88, 42, 255]));
        let encoded = STANDARD.encode(png_bytes(&img));

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.server_addr());
        let handle = std::thread::spawn(move || {
            let mut req = server.recv().unwrap();
            assert_eq!(
                req.url(),
                "/v1beta/models/gemini-3.1-flash-image:generateContent"
            );
            let key_hdr = req
                .headers()
                .iter()
                .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("x-goog-api-key"))
                .map(|h| h.value.as_str().to_owned());
            assert_eq!(key_hdr.as_deref(), Some("AIzaSyMockGeminiKey123456789"));
            let mut body = String::new();
            req.as_reader().read_to_string(&mut body).unwrap();
            let payload: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(payload["contents"][0]["parts"][0]["text"], "Warm terracotta vase");
            assert_eq!(payload["generationConfig"]["imageConfig"]["aspectRatio"], "3:4");
            let resp = tiny_http::Response::from_string(
                json!({
                    "candidates": [{
                        "content": {
                            "parts": [{ "inlineData": { "mimeType": "image/png", "data": encoded } }]
                        }
                    }]
                })
                .to_string(),
            );
            let _ = req.respond(resp);
        });

        let result = generate_asset_with_endpoint(
            project.path(),
            &GenerateAssetRequest {
                prompt: "Warm terracotta vase".into(),
                out_name: "vase.png".into(),
                negative_prompt: None,
                aspect_ratio: Some("3:4".into()),
                provider: Some("gemini".into()),
                source_image: None,
                cutout: false,
                tolerance: None,
                trim: false,
                pad: None,
            },
            &GenerationEndpoint {
                provider: "gemini".into(),
                api_key: secret.into(),
                model: DEFAULT_GEMINI_MODEL.into(),
                endpoint_base: base,
            },
        )
        .unwrap();
        handle.join().unwrap();

        assert_eq!(result.path, "assets/vase.png");
        assert_eq!(result.html_src, "../assets/vase.png");
        assert_eq!(result.provider, "gemini");
        assert_eq!(result.model, DEFAULT_GEMINI_MODEL);
        assert_eq!((result.width, result.height), (16, 12));
        assert_eq!(result.opaque_pct, 100.0);
        let saved = image::open(project.path().join(&result.path))
            .unwrap()
            .into_rgba8();
        assert_eq!(saved.get_pixel(4, 4).0, [220, 88, 42, 255]);
    }

    #[test]
    fn generate_asset_xai_mock_generation_and_image_edit() {
        let project = tempfile::tempdir().unwrap();
        let secret = "xai-mock-secret-123456789";
        let gen_img = RgbaImage::from_pixel(16, 12, Rgba([36, 99, 235, 255]));
        let edit_img = RgbaImage::from_pixel(16, 12, Rgba([16, 185, 129, 255]));
        let gen_b64 = STANDARD.encode(png_bytes(&gen_img));
        let edit_b64 = STANDARD.encode(png_bytes(&edit_img));

        let refs_dir = project.path().join("references");
        fs::create_dir_all(&refs_dir).unwrap();
        fs::write(refs_dir.join("seed.png"), png_bytes(&gen_img)).unwrap();

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.server_addr());
        let handle = std::thread::spawn(move || {
            let mut req1 = server.recv().unwrap();
            assert_eq!(req1.url(), "/v1/images/generations");
            let auth1 = req1
                .headers()
                .iter()
                .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("authorization"))
                .map(|h| h.value.as_str().to_owned());
            assert_eq!(auth1.as_deref(), Some("Bearer xai-mock-secret-123456789"));
            let mut body1 = String::new();
            req1.as_reader().read_to_string(&mut body1).unwrap();
            let payload1: Value = serde_json::from_str(&body1).unwrap();
            assert_eq!(payload1["model"], DEFAULT_XAI_MODEL);
            assert_eq!(payload1["aspect_ratio"], "16:9");
            assert_eq!(payload1["response_format"], "b64_json");
            let _ = req1.respond(tiny_http::Response::from_string(
                json!({ "data": [{ "b64_json": gen_b64 }] }).to_string(),
            ));

            let mut req2 = server.recv().unwrap();
            assert_eq!(req2.url(), "/v1/images/edits");
            let mut body2 = String::new();
            req2.as_reader().read_to_string(&mut body2).unwrap();
            let payload2: Value = serde_json::from_str(&body2).unwrap();
            assert_eq!(payload2["model"], DEFAULT_XAI_MODEL);
            assert!(payload2["image"]["url"]
                .as_str()
                .unwrap_or("")
                .starts_with("data:image/png;base64,"));
            let _ = req2.respond(tiny_http::Response::from_string(
                json!({ "data": [{ "b64_json": edit_b64 }] }).to_string(),
            ));
        });

        let endpoint = GenerationEndpoint {
            provider: "xai".into(),
            api_key: secret.into(),
            model: DEFAULT_XAI_MODEL.into(),
            endpoint_base: base,
        };
        let generated = generate_asset_with_endpoint(
            project.path(),
            &GenerateAssetRequest {
                prompt: "Ethereal daylight sky over glass pavilion".into(),
                out_name: "sky-hero".into(),
                negative_prompt: Some("text, watermark".into()),
                aspect_ratio: Some("16:9".into()),
                provider: Some("xai".into()),
                source_image: None,
                cutout: false,
                tolerance: None,
                trim: false,
                pad: None,
            },
            &endpoint,
        )
        .unwrap();
        assert_eq!(generated.provider, "xai");
        assert_eq!(generated.model, DEFAULT_XAI_MODEL);
        assert_eq!(generated.path, "assets/sky-hero.png");

        let edited = generate_asset_with_endpoint(
            project.path(),
            &GenerateAssetRequest {
                prompt: "Shift lighting to golden hour".into(),
                out_name: "sky-hero-edit".into(),
                negative_prompt: None,
                aspect_ratio: Some("16:9".into()),
                provider: Some("xai".into()),
                source_image: Some("references/seed.png".into()),
                cutout: false,
                tolerance: None,
                trim: false,
                pad: None,
            },
            &endpoint,
        )
        .unwrap();
        handle.join().unwrap();

        assert_eq!(edited.path, "assets/sky-hero-edit.png");
        let saved = image::open(project.path().join(&edited.path))
            .unwrap()
            .into_rgba8();
        assert_eq!(saved.get_pixel(4, 4).0, [16, 185, 129, 255]);
    }

    #[test]
    fn external_asset_roots_read_env_var() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let env_dir_a = home.join("env-assets-a");
        let env_dir_b = home.join("env-assets-b");
        fs::create_dir_all(&env_dir_a).unwrap();
        fs::create_dir_all(&env_dir_b).unwrap();

        let allowed_env = std::env::join_paths([
            "~/env-assets-a",
            "~/env-assets-b",
            "~/env-assets-a",
            "~/missing-dir",
        ])
        .unwrap()
        .to_string_lossy()
        .into_owned();
        let roots = collect_external_asset_roots_with(Some(&allowed_env), &home);
        assert_eq!(
            roots,
            vec![
                fs::canonicalize(&env_dir_a).unwrap(),
                fs::canonicalize(&env_dir_b).unwrap(),
            ]
        );
        assert!(collect_external_asset_roots_with(None, &home).is_empty());
    }

    #[test]
    fn studio_cutout_script_resolves_dynamically_with_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();

        let cwd_root = dir.path().join("cwd");
        let cwd_script = cwd_root.join("scripts/studio_cutout.py");
        fs::create_dir_all(cwd_script.parent().unwrap()).unwrap();
        fs::write(&cwd_script, "# cwd").unwrap();
        assert_eq!(
            resolve_studio_cutout_script(&home, None, None, Some(&cwd_root)),
            Some(cwd_script.clone())
        );

        let bundle_exe = dir.path().join("App.app/Contents/MacOS/Lane");
        let bundle_script = dir.path().join("App.app/Contents/Resources/scripts/studio_cutout.py");
        fs::create_dir_all(bundle_script.parent().unwrap()).unwrap();
        fs::write(&bundle_script, "# bundle").unwrap();
        assert_eq!(
            resolve_studio_cutout_script(&home, None, Some(&bundle_exe), Some(&cwd_root)),
            Some(bundle_script)
        );

        let env_root = dir.path().join("env-root");
        let env_script = env_root.join("scripts/studio_cutout.py");
        fs::create_dir_all(env_script.parent().unwrap()).unwrap();
        fs::write(&env_script, "# env").unwrap();
        assert_eq!(
            resolve_studio_cutout_script(
                &home,
                env_root.to_str(),
                Some(&bundle_exe),
                Some(&cwd_root),
            ),
            Some(env_script)
        );
    }
}
