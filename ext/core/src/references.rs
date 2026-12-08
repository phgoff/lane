
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};

const REFERENCES_JSON: &str = "canvas-references.json";

fn default_page_id() -> String {
    "page-1".to_string()
}

fn default_ref_width() -> i32 {
    393
}

fn default_ref_height() -> i32 {
    852
}

fn target_ref_dimensions(width: u32, height: u32) -> (i32, i32) {
    let (max_w, max_h) = if width > height {
        (960.0_f64, 900.0_f64)
    } else {
        (393.0_f64, 1100.0_f64)
    };
    let scale = (max_w / f64::from(width))
        .min(max_h / f64::from(height))
        .min(1.0);
    (
        (f64::from(width) * scale).round().max(1.0) as i32,
        (f64::from(height) * scale).round().max(1.0) as i32,
    )
}

#[derive(JsObject, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CanvasReference {
    pub id: String,
    #[serde(default = "default_page_id")]
    pub page: String,
    pub title: String,
    /// Project-relative path (e.g. `references/ref-1.png`), loopback/external URL, or catalog ref ID.
    pub src: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(default)]
    pub x: i32,
    #[serde(default)]
    pub y: i32,
    #[serde(default = "default_ref_width")]
    pub width: i32,
    #[serde(default = "default_ref_height")]
    pub height: i32,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub locked: bool,
}

fn references_json_path(proj_dir: &Path) -> PathBuf {
    proj_dir.join(REFERENCES_JSON)
}

fn is_image_ext(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "webp" | "avif" | "svg" | "gif" | "heic" | "heif")
    )
}

fn sanitize_stem(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "reference".to_string()
    } else {
        trimmed
    }
}

fn discover_disk_reference_images(proj_dir: &Path) -> Vec<CanvasReference> {
    let refs_dir = proj_dir.join("references");
    let Ok(entries) = fs::read_dir(&refs_dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && is_image_ext(p))
        .collect();
    files.sort();

    files
        .into_iter()
        .enumerate()
        .map(|(idx, path)| {
            let file_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("reference.png");
            let stem = path
                .file_stem()
                .and_then(|n| n.to_str())
                .unwrap_or("Reference")
                .replace(['-', '_'], " ");
            CanvasReference {
                id: format!("disk-ref-{}", idx + 1),
                page: default_page_id(),
                title: stem,
                src: format!("references/{file_name}"),
                app: None,
                x: 472,
                y: (idx as i32) * 392,
                width: default_ref_width(),
                height: default_ref_height(),
                hidden: false,
                locked: false,
            }
        })
        .collect()
}

pub fn list_references_in_dir(proj_dir: &Path) -> Vec<CanvasReference> {
    let path = references_json_path(proj_dir);
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(items) = serde_json::from_str::<Vec<CanvasReference>>(&raw) {
            return items;
        }
    }
    discover_disk_reference_images(proj_dir)
}

pub fn save_references_in_dir(
    proj_dir: &Path,
    items: &[CanvasReference],
) -> Result<Vec<CanvasReference>, String> {
    let path = references_json_path(proj_dir);
    crate::atomic_write_file(&path, &references_json(items)?, REFERENCES_JSON)?;
    Ok(items.to_vec())
}

fn references_json(items: &[CanvasReference]) -> Result<String, String> {
    let body = serde_json::to_string_pretty(items)
        .map_err(|e| format!("Failed serializing canvas references: {e}"))?;
    Ok(format!("{body}\n"))
}

pub fn import_reference_file_in_dir(
    proj_dir: &Path,
    source_path: &Path,
    page: &str,
    x: i32,
    y: i32,
) -> Result<Vec<CanvasReference>, String> {
    if !source_path.is_file() {
        return Err(format!(
            "Reference source file not found: {}",
            source_path.display()
        ));
    }
    import_reference_in_dir(proj_dir, source_path, page, x, y, || {
        fs::read(source_path).map_err(|e| format!("Failed reading reference image: {e}"))
    })
}

pub fn import_reference_image_in_dir(
    proj_dir: &Path,
    filename: &Path,
    image: Vec<u8>,
    page: &str,
    x: i32,
    y: i32,
) -> Result<Vec<CanvasReference>, String> {
    import_reference_in_dir(proj_dir, filename, page, x, y, || Ok(image))
}

fn import_reference_in_dir(
    proj_dir: &Path,
    filename: &Path,
    page: &str,
    x: i32,
    y: i32,
    read_image: impl FnOnce() -> Result<Vec<u8>, String>,
) -> Result<Vec<CanvasReference>, String> {
    if !is_image_ext(filename) {
        return Err(format!(
            "Unsupported reference image type: {}",
            filename.display()
        ));
    }

    let ext = filename
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| "png".to_string());
    let raw_stem = filename
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("reference");
    let clean_stem = sanitize_stem(raw_stem);
    let display_title = {
        let t = raw_stem.replace(['-', '_'], " ").trim().to_string();
        if t.is_empty() {
            "Reference".to_string()
        } else {
            t
        }
    };

    let mut items = list_references_in_dir(proj_dir);
    let refs_dir = proj_dir.join("references");
    let mut dest_name = format!("{clean_stem}.{ext}");
    let mut dest_path = refs_dir.join(&dest_name);
    let mut suffix = 2u32;
    while dest_path.exists() {
        dest_name = format!("{clean_stem}-{suffix}.{ext}");
        dest_path = refs_dir.join(&dest_name);
        suffix += 1;
    }

    let mut id_num = items.len() + 1;
    let mut id = format!("ref-import-{id_num}");
    while items.iter().any(|item| item.id == id) {
        id_num += 1;
        id = format!("ref-import-{id_num}");
    }

    let target_page = if page.trim().is_empty() {
        default_page_id()
    } else {
        page.trim().to_string()
    };

    let source = format!("references/{dest_name}");
    let image = read_image()?;
    let (width, height) = image::ImageReader::new(Cursor::new(&image))
        .with_guessed_format()
        .ok()
        .and_then(|reader| reader.into_dimensions().ok())
        .filter(|&(width, height)| width > 0 && height > 0)
        .map(|(width, height)| target_ref_dimensions(width, height))
        .unwrap_or_else(|| (default_ref_width(), default_ref_height()));
    let mut changes = crate::checkpoints::FileChanges::new();
    changes.insert(PathBuf::from(&source), Some(image));
    items.push(CanvasReference {
        id,
        page: target_page,
        title: display_title,
        src: source,
        app: None,
        x,
        y,
        width,
        height,
        hidden: false,
        locked: false,
    });

    crate::checkpoints::text_change(&mut changes, REFERENCES_JSON, references_json(&items)?);
    crate::checkpoints::replace_files(proj_dir, changes)?;
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lane-refs-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn references_save_and_list_round_trip() {
        let dir = temp_dir("roundtrip");
        assert!(list_references_in_dir(&dir).is_empty());

        let items = vec![CanvasReference {
            id: "ref-1".into(),
            page: "page-1".into(),
            title: "Checkout Hero".into(),
            src: "references/checkout.png".into(),
            app: Some("Linear".into()),
            x: -320,
            y: 24,
            width: 280,
            height: 360,
            hidden: false,
            locked: true,
        }];
        let saved = save_references_in_dir(&dir, &items).unwrap();
        assert_eq!(saved.len(), 1);

        let loaded = list_references_in_dir(&dir);
        assert_eq!(loaded, items);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn references_discovers_images_in_references_dir() {
        let dir = temp_dir("discover");
        fs::create_dir_all(dir.join("references")).unwrap();
        fs::write(dir.join("references/onboarding-step.png"), b"png").unwrap();
        fs::write(dir.join("references/notes.txt"), b"ignore").unwrap();

        let discovered = list_references_in_dir(&dir);
        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0].src, "references/onboarding-step.png");
        assert_eq!(discovered[0].title, "onboarding step");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn references_failed_import_leaves_no_discoverable_image() {
        let project = tempfile::tempdir().unwrap();
        let sources = tempfile::tempdir().unwrap();
        let source = sources.path().join("New.png");
        fs::write(&source, b"new image").unwrap();
        fs::create_dir(project.path().join("canvas-references.json")).unwrap();

        assert!(import_reference_file_in_dir(project.path(), &source, "page-2", 4, 20).is_err());
        assert!(list_references_in_dir(project.path()).is_empty());
        assert!(!project.path().join("references/new.png").exists());
    }

    #[test]
    fn references_import_file_validates_copies_and_deduplicates() {
        let proj = temp_dir("import-proj");
        let src_dir = temp_dir("import-src");

        let valid_img = src_dir.join("Hero Screen (v1).PNG");
        fs::write(&valid_img, b"fake-png-bytes").unwrap();
        let bad_file = src_dir.join("readme.txt");
        fs::write(&bad_file, b"not-an-image").unwrap();

        assert!(import_reference_file_in_dir(&proj, &bad_file, "page-1", 0, 0).is_err());

        let first = import_reference_file_in_dir(&proj, &valid_img, "page-1", 120, 80).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].src, "references/hero-screen-v1.png");
        assert_eq!(first[0].x, 120);
        assert_eq!(first[0].y, 80);
        assert!(proj.join("references/hero-screen-v1.png").is_file());

        let second = import_reference_file_in_dir(&proj, &valid_img, "page-1", 160, 120).unwrap();
        assert_eq!(second.len(), 2);
        assert_eq!(second[1].src, "references/hero-screen-v1-2.png");
        assert!(proj.join("references/hero-screen-v1-2.png").is_file());

        let persisted = list_references_in_dir(&proj);
        assert_eq!(persisted.len(), 2);
        save_references_in_dir(&proj, &[]).unwrap();
        assert!(list_references_in_dir(&proj).is_empty());
        assert!(proj.join("references/hero-screen-v1.png").is_file());

        let _ = fs::remove_dir_all(&proj);
        let _ = fs::remove_dir_all(&src_dir);
    }

    #[test]
    fn references_import_image_contents_keeps_proportions_and_persists() {
        let project = tempfile::tempdir().unwrap();
        let mut small_img = Cursor::new(Vec::new());
        image::RgbImage::new(560, 280)
            .write_to(&mut small_img, image::ImageFormat::Png)
            .unwrap();
        let bytes = small_img.into_inner();
        let items = import_reference_image_in_dir(
            project.path(),
            Path::new("Safari Image.png"),
            bytes.clone(),
            "page-2",
            30,
            40,
        )
        .unwrap();

        assert_eq!((items[0].width, items[0].height), (560, 280));
        assert_eq!(items[0].page, "page-2");
        assert_eq!(fs::read(project.path().join(&items[0].src)).unwrap(), bytes);
        assert_eq!(list_references_in_dir(project.path()), items);
        assert_eq!(target_ref_dimensions(1179, 2556), (393, 852));
        assert_eq!(target_ref_dimensions(1920, 1080), (960, 540));
    }
}
