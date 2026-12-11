use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use zip::ZipArchive;

pub const DEEPSEEK_CHAN_PAGE_URL: &str =
    "https://vgen.co/KAMIYA/product/deepseek-chan-deepseek-free-live2d-model-layered-psd-psd/1c55a71a-2747-4616-819d-2dc0a934089d";
pub const LIVE2D_CUBISM_WEB_URL: &str = "https://www.live2d.com/en/sdk/download/web/";
pub const LIVE2D_CUBISM_NATIVE_URL: &str = "https://www.live2d.com/en/sdk/download/native/";
pub const MAX_UNCOMPRESSED_BYTES: u64 = 512 * 1024 * 1024;
pub const MAX_CUBISM_CORE_BYTES: u64 = 32 * 1024 * 1024;

const DEEPSEEK_CHAN_PRESET_JSON: &str = r#"{
  "stateMotions": { "idle": "IDLE" },
  "stateExpressions": {
    "excited": "爱心眼",
    "sad": "流泪",
    "angry": "黑脸",
    "disgusted": "屑屑眼"
  },
  "smileParams": ["EyeSmile"],
  "attribution": {
    "art": "神宫凉子",
    "live2d": "霓虹猫_NeonNeko"
  }
}"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarImportResult {
    pub success: bool,
    pub model3_json_path: Option<String>,
    pub avatar_name: Option<String>,
    pub preset_written: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CubismCoreImportResult {
    pub success: bool,
    pub core_path: Option<String>,
    pub web_core_available: bool,
    pub native_core_available: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Live2DStatus {
    pub web_core_installed: bool,
    pub native_core_installed: bool,
    pub web_core_url: Option<String>,
    pub avatars: Vec<InstalledAvatarInfo>,
    pub active_avatar_slug: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledAvatarInfo {
    pub slug: String,
    pub format: String,
    pub model3_relative_path: String,
    pub model3_url: String,
    pub preview_image_url: Option<String>,
    pub poster_url: Option<String>,
    pub preview_webp_url: Option<String>,
    pub has_preset: bool,
}

pub fn avatar_protocol_url(rel: &str) -> String {
    let clean = rel.trim_start_matches('/');
    #[cfg(target_os = "windows")]
    {
        format!("http://mana-avatar.localhost/{clean}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("mana-avatar://localhost/{clean}")
    }
}

fn find_preview_image_url(model3_path: &Path, avatars_root: &Path) -> Option<String> {
    let parent = model3_path.parent()?;
    let file_name = model3_path.file_name()?.to_string_lossy();
    let lower = file_name.to_lowercase();
    let stem = lower
        .strip_suffix(".model3.json")
        .map(|s| &file_name[..s.len()])
        .or_else(|| model3_path.file_stem().and_then(|s| s.to_str()));

    let mut chosen: Option<PathBuf> = None;
    if let Some(stem_name) = stem {
        let preferred = parent.join(format!("{stem_name}.png"));
        if preferred.is_file() {
            chosen = Some(preferred);
        }
    }

    if chosen.is_none() {
        if let Ok(entries) = std::fs::read_dir(parent) {
            let mut pngs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.is_file()
                        && p.extension()
                            .and_then(|x| x.to_str())
                            .map(|x| x.eq_ignore_ascii_case("png"))
                            .unwrap_or(false)
                })
                .collect();
            pngs.sort();
            chosen = pngs.into_iter().next();
        }
    }

    let png_path = chosen?;
    let rel = png_path.strip_prefix(avatars_root).ok()?;
    let rel_slash = rel.to_string_lossy().replace('\\', "/");
    Some(avatar_protocol_url(&format!("avatars/{rel_slash}")))
}

fn find_named_asset_url(parent: &Path, avatars_root: &Path, names: &[&str]) -> Option<String> {
    for name in names {
        let candidate = parent.join(name);
        if candidate.is_file() {
            if let Ok(rel) = candidate.strip_prefix(avatars_root) {
                let rel_slash = rel.to_string_lossy().replace('\\', "/");
                return Some(avatar_protocol_url(&format!("avatars/{rel_slash}")));
            }
        }
    }
    None
}

pub fn get_live2d_status(
    avatars_root: &Path,
    cubism_core_dir: &Path,
    active_slug: Option<&str>,
) -> Live2DStatus {
    let web_core = cubism_core_dir.join("live2dcubismcore.min.js").is_file();
    let native_core = find_native_cubism_core(cubism_core_dir).is_some();

    let mut avatars = Vec::new();
    if let Ok(entries) = std::fs::read_dir(avatars_root) {
        let mut dirs: Vec<PathBuf> = entries
            .flatten()
            .filter(|e| e.path().is_dir() && !e.file_name().to_string_lossy().starts_with('.'))
            .map(|e| e.path())
            .collect();
        dirs.sort();

        for dir in dirs {
            let slug = dir
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            let mana_puppet = dir.join("mana-puppet.json");
            let found = if let Some(model3) = find_first_model3_json(&dir) {
                Some(("live2d", model3))
            } else if dir.join("model.vrm").is_file() {
                Some(("vrm", dir.join("model.vrm")))
            } else if mana_puppet.is_file() {
                Some(("mana2d", mana_puppet))
            } else {
                None
            };
            if let Some((format, model_path)) = found {
                if let Ok(rel) = model_path.strip_prefix(avatars_root) {
                    let rel_slash = rel.to_string_lossy().replace('\\', "/");
                    let parent = model_path.parent().unwrap_or(&dir);
                    let has_preset = parent.join("mana-avatar.json").is_file();
                    let preview_image_url = find_preview_image_url(&model_path, avatars_root);
                    let poster_url = find_named_asset_url(
                        parent,
                        avatars_root,
                        &["poster.jpg", "poster.webp", "cover.webp"],
                    )
                    .or_else(|| preview_image_url.clone());
                    let preview_webp_url =
                        find_named_asset_url(parent, avatars_root, &["preview.webp"]);
                    avatars.push(InstalledAvatarInfo {
                        slug,
                        format: format.to_string(),
                        model3_relative_path: rel_slash.clone(),
                        model3_url: avatar_protocol_url(&format!("avatars/{rel_slash}")),
                        preview_image_url,
                        poster_url,
                        preview_webp_url,
                        has_preset,
                    });
                }
            }
        }
    }

    Live2DStatus {
        web_core_installed: web_core,
        native_core_installed: native_core,
        web_core_url: web_core.then(|| avatar_protocol_url("cubism-core/live2dcubismcore.min.js")),
        avatars,
        active_avatar_slug: active_slug.map(|s| s.to_string()),
    }
}

pub fn import_avatar_zip(zip_path: &Path, avatars_root: &Path) -> AvatarImportResult {
    if !zip_path.is_file() {
        return AvatarImportResult {
            success: false,
            model3_json_path: None,
            avatar_name: None,
            preset_written: false,
            error: Some("Archive file does not exist.".to_string()),
        };
    }

    if let Err(e) = std::fs::create_dir_all(avatars_root) {
        return AvatarImportResult {
            success: false,
            model3_json_path: None,
            avatar_name: None,
            preset_written: false,
            error: Some(format!("Could not create avatars directory: {e}")),
        };
    }

    let file = match File::open(zip_path) {
        Ok(f) => f,
        Err(e) => {
            return AvatarImportResult {
                success: false,
                model3_json_path: None,
                avatar_name: None,
                preset_written: false,
                error: Some(format!("Could not open archive: {e}")),
            };
        }
    };

    let mut archive = match ZipArchive::new(file) {
        Ok(a) => a,
        Err(_) => {
            return AvatarImportResult {
                success: false,
                model3_json_path: None,
                avatar_name: None,
                preset_written: false,
                error: Some("Invalid or corrupted ZIP archive.".to_string()),
            };
        }
    };

    let mut total_bytes: u64 = 0;
    let mut file_names: Vec<String> = Vec::new();
    let mut has_model3 = false;
    let mut has_moc3 = false;

    for i in 0..archive.len() {
        let entry = match archive.by_index(i) {
            Ok(e) => e,
            Err(e) => {
                return AvatarImportResult {
                    success: false,
                    model3_json_path: None,
                    avatar_name: None,
                    preset_written: false,
                    error: Some(format!("Corrupted archive entry: {e}")),
                };
            }
        };
        let normalized = entry.name().replace('\\', "/");
        if has_traversal_segment(&normalized) {
            return AvatarImportResult {
                success: false,
                model3_json_path: None,
                avatar_name: None,
                preset_written: false,
                error: Some(format!("Unsafe archive entry path: {}", entry.name())),
            };
        }
        if entry.is_dir() || normalized.ends_with('/') {
            continue;
        }
        total_bytes = total_bytes.saturating_add(entry.size());
        if total_bytes > MAX_UNCOMPRESSED_BYTES {
            return AvatarImportResult {
                success: false,
                model3_json_path: None,
                avatar_name: None,
                preset_written: false,
                error: Some("Archive exceeds maximum allowed size (512 MB).".to_string()),
            };
        }
        let lower = normalized.to_lowercase();
        if lower.ends_with(".model3.json") {
            has_model3 = true;
        }
        if lower.ends_with(".moc3") {
            has_moc3 = true;
        }
        file_names.push(normalized);
    }

    if !has_model3 || !has_moc3 {
        return AvatarImportResult {
            success: false,
            model3_json_path: None,
            avatar_name: None,
            preset_written: false,
            error: Some("This ZIP does not contain a Live2D model (.model3.json and .moc3).".to_string()),
        };
    }

    let common_prefix = find_common_root_folder(&file_names);
    let staging_dir = avatars_root.join(format!(".import-{}", uuid_simple()));
    if let Err(e) = std::fs::create_dir_all(&staging_dir) {
        return AvatarImportResult {
            success: false,
            model3_json_path: None,
            avatar_name: None,
            preset_written: false,
            error: Some(format!("Could not create staging directory: {e}")),
        };
    }

    let extract_result = (|| -> Result<(), String> {
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
            let normalized = entry.name().replace('\\', "/");
            if entry.is_dir() || normalized.ends_with('/') {
                continue;
            }
            let rel = match &common_prefix {
                Some(prefix) if normalized.starts_with(prefix) => &normalized[prefix.len()..],
                _ => &normalized,
            };
            let rel = rel.trim_start_matches('/');
            if rel.is_empty() {
                continue;
            }
            let dest = safe_join(&staging_dir, rel)
                .ok_or_else(|| format!("Unsafe archive entry path: {}", entry.name()))?;
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut out = File::create(&dest).map_err(|e| e.to_string())?;
            let mut buf = Vec::new();
            entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
            out.write_all(&buf).map_err(|e| e.to_string())?;
        }
        Ok(())
    })();

    if let Err(e) = extract_result {
        let _ = std::fs::remove_dir_all(&staging_dir);
        return AvatarImportResult {
            success: false,
            model3_json_path: None,
            avatar_name: None,
            preset_written: false,
            error: Some(e),
        };
    }

    let extracted_model3 = match find_first_model3_json(&staging_dir) {
        Some(p) => p,
        None => {
            let _ = std::fs::remove_dir_all(&staging_dir);
            return AvatarImportResult {
                success: false,
                model3_json_path: None,
                avatar_name: None,
                preset_written: false,
                error: Some("Could not locate extracted .model3.json.".to_string()),
            };
        }
    };

    let model_dir_stage = extracted_model3.parent().unwrap_or(&staging_dir);
    let is_deepseek = is_deepseek_chan_model(&extracted_model3, model_dir_stage);
    let slug = if is_deepseek {
        "deepseek-chan".to_string()
    } else {
        let stem = extracted_model3
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.trim_end_matches(".model3.json"))
            .unwrap_or("custom-avatar");
        let zip_stem = zip_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("custom-avatar");
        sanitize_slug(stem, zip_stem)
    };

    let target_dir = avatars_root.join(&slug);
    if target_dir.exists() {
        let _ = std::fs::remove_dir_all(&target_dir);
    }
    if let Err(e) = std::fs::rename(&staging_dir, &target_dir) {
        let _ = std::fs::remove_dir_all(&staging_dir);
        return AvatarImportResult {
            success: false,
            model3_json_path: None,
            avatar_name: None,
            preset_written: false,
            error: Some(format!("Could not move extracted avatar into place: {e}")),
        };
    }

    let final_model3 = find_first_model3_json(&target_dir).unwrap_or_else(|| target_dir.clone());
    let final_model_dir = final_model3.parent().unwrap_or(&target_dir);
    let preset_path = final_model_dir.join("mana-avatar.json");
    let mut preset_written = false;
    if is_deepseek && !preset_path.is_file() {
        if std::fs::write(&preset_path, DEEPSEEK_CHAN_PRESET_JSON).is_ok() {
            preset_written = true;
        }
    }

    AvatarImportResult {
        success: true,
        model3_json_path: Some(final_model3.to_string_lossy().to_string()),
        avatar_name: Some(slug),
        preset_written,
        error: None,
    }
}

/// Imports either a Web SDK `live2dcubismcore.min.js` (directly or from a Cubism SDK for Web ZIP)
/// and/or the platform's native Cubism Core library (`Live2DCubismCore.dll` / `.dylib` / `.so`).
pub fn import_cubism_core(source_path: &Path, cubism_core_dir: &Path) -> CubismCoreImportResult {
    if !source_path.is_file() {
        return CubismCoreImportResult {
            success: false,
            core_path: None,
            web_core_available: false,
            native_core_available: false,
            error: Some("Selected file does not exist.".to_string()),
        };
    }

    if let Err(e) = std::fs::create_dir_all(cubism_core_dir) {
        return CubismCoreImportResult {
            success: false,
            core_path: None,
            web_core_available: false,
            native_core_available: false,
            error: Some(format!("Could not create cubism-core directory: {e}")),
        };
    }

    let file_name_lower = source_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();

    let mut imported_path: Option<PathBuf> = None;

    if file_name_lower == "live2dcubismcore.min.js" || file_name_lower.ends_with(".js") {
        let dest = cubism_core_dir.join("live2dcubismcore.min.js");
        if let Err(e) = std::fs::copy(source_path, &dest) {
            return fail_cubism(format!("Could not copy live2dcubismcore.min.js: {e}"));
        }
        imported_path = Some(dest);
    } else if file_name_lower.ends_with(".dll")
        || file_name_lower.ends_with(".dylib")
        || file_name_lower.ends_with(".so")
    {
        let data = match std::fs::read(source_path) {
            Ok(d) => d,
            Err(e) => return fail_cubism(format!("Could not read binary: {e}")),
        };
        if !validate_native_binary_header(&data, &file_name_lower) {
            return fail_cubism("Selected file does not have a valid native binary header.".to_string());
        }
        let target_name = if file_name_lower.ends_with(".dll") {
            "Live2DCubismCore.dll"
        } else if file_name_lower.ends_with(".dylib") {
            "libLive2DCubismCore.dylib"
        } else {
            "libLive2DCubismCore.so"
        };
        let dest = cubism_core_dir.join(target_name);
        if let Err(e) = std::fs::write(&dest, data) {
            return fail_cubism(format!("Could not write native core library: {e}"));
        }
        imported_path = Some(dest);
    } else {
        // Treat as Cubism SDK ZIP (Web or Native).
        let file = match File::open(source_path) {
            Ok(f) => f,
            Err(e) => return fail_cubism(format!("Could not open ZIP: {e}")),
        };
        let mut archive = match ZipArchive::new(file) {
            Ok(a) => a,
            Err(_) => return fail_cubism("Invalid or corrupted ZIP archive.".to_string()),
        };

        let mut web_idx: Option<usize> = None;
        let mut native_idx: Option<(usize, String)> = None;
        for i in 0..archive.len() {
            let entry = match archive.by_index(i) {
                Ok(e) => e,
                Err(_) => continue,
            };
            let norm = entry.name().replace('\\', "/");
            if has_traversal_segment(&norm) || entry.size() > MAX_CUBISM_CORE_BYTES {
                continue;
            }
            let lower = norm.to_lowercase();
            if lower.ends_with("/live2dcubismcore.min.js") || lower == "live2dcubismcore.min.js" {
                web_idx = Some(i);
            }
            if is_matching_native_core_entry(&lower) {
                let target_name = if cfg!(windows) {
                    "Live2DCubismCore.dll"
                } else if cfg!(target_os = "macos") {
                    "libLive2DCubismCore.dylib"
                } else {
                    "libLive2DCubismCore.so"
                };
                native_idx = Some((i, target_name.to_string()));
            }
        }

        if let Some(idx) = web_idx {
            let mut entry = archive.by_index(idx).map_err(|e| e.to_string()).unwrap();
            let mut bytes = Vec::new();
            if entry.read_to_end(&mut bytes).is_ok() {
                let dest = cubism_core_dir.join("live2dcubismcore.min.js");
                if std::fs::write(&dest, bytes).is_ok() {
                    imported_path = Some(dest);
                }
            }
        }

        if let Some((idx, target_name)) = native_idx {
            let mut entry = archive.by_index(idx).map_err(|e| e.to_string()).unwrap();
            let mut bytes = Vec::new();
            if entry.read_to_end(&mut bytes).is_ok()
                && validate_native_binary_header(&bytes, &target_name.to_lowercase())
            {
                let dest = cubism_core_dir.join(target_name);
                if std::fs::write(&dest, bytes).is_ok() && imported_path.is_none() {
                    imported_path = Some(dest);
                }
            }
        }

        if imported_path.is_none() {
            return fail_cubism(
                "Could not find live2dcubismcore.min.js or platform Live2DCubismCore library inside this ZIP."
                    .to_string(),
            );
        }
    }

    CubismCoreImportResult {
        success: true,
        core_path: imported_path.map(|p| p.to_string_lossy().to_string()),
        web_core_available: cubism_core_dir.join("live2dcubismcore.min.js").is_file(),
        native_core_available: find_native_cubism_core(cubism_core_dir).is_some(),
        error: None,
    }
}

/// Resolves a scoped `mana-avatar://` request path strictly within `avatars_root` or `cubism_core_dir`.
/// Prevents any directory traversal or access outside those two roots.
pub fn resolve_scoped_avatar_asset(
    request_path: &str,
    avatars_root: &Path,
    cubism_core_dir: &Path,
) -> Option<PathBuf> {
    let decoded = urlencoding_decode(request_path.trim_start_matches('/'))?;
    if has_traversal_segment(&decoded) {
        return None;
    }

    let (base, rel) = if let Some(rest) = decoded.strip_prefix("avatars/") {
        (avatars_root, rest)
    } else if let Some(rest) = decoded.strip_prefix("cubism-core/") {
        (cubism_core_dir, rest)
    } else {
        return None;
    };

    let candidate = safe_join(base, rel)?;
    let canon_base = std::fs::canonicalize(base).ok()?;
    let canon_file = std::fs::canonicalize(&candidate).ok()?;
    if canon_file.starts_with(&canon_base) && canon_file.is_file() {
        Some(canon_file)
    } else {
        None
    }
}

fn fail_cubism(error: String) -> CubismCoreImportResult {
    CubismCoreImportResult {
        success: false,
        core_path: None,
        web_core_available: false,
        native_core_available: false,
        error: Some(error),
    }
}

pub(super) fn find_native_cubism_core(dir: &Path) -> Option<PathBuf> {
    let name = if cfg!(target_os = "windows") {
        "Live2DCubismCore.dll"
    } else if cfg!(target_os = "macos") {
        "libLive2DCubismCore.dylib"
    } else {
        "libLive2DCubismCore.so"
    };
    let path = dir.join(name);
    path.is_file().then_some(path)
}

fn is_matching_native_core_entry(lower: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        lower.ends_with("core/dll/windows/x86_64/live2dcubismcore.dll")
            || (lower.ends_with("/live2dcubismcore.dll") && !lower.contains("/x86/"))
    }
    #[cfg(target_os = "macos")]
    {
        lower.ends_with("liblive2dcubismcore.dylib") && lower.contains("/macos/")
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        lower.ends_with("liblive2dcubismcore.so") && lower.contains("/linux/")
    }
}

fn validate_native_binary_header(bytes: &[u8], lower_name: &str) -> bool {
    if bytes.len() < 64 {
        return false;
    }
    if lower_name.ends_with(".dll") {
        bytes[0] == 0x4D && bytes[1] == 0x5A
    } else if lower_name.ends_with(".dylib") {
        // Mach-O 64-bit / universal fat header
        matches!(
            &bytes[..4],
            [0xCF, 0xFA, 0xED, 0xFE] | [0xFE, 0xED, 0xFA, 0xCF] | [0xCA, 0xFE, 0xBA, 0xBE]
        )
    } else if lower_name.ends_with(".so") {
        &bytes[..4] == b"\x7FELF"
    } else {
        false
    }
}

pub fn is_deepseek_chan_model(model3_json_path: &Path, model_dir: &Path) -> bool {
    let name = model3_json_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if name.contains("大肥鱼") || name.to_lowercase().contains("deepseek") {
        return true;
    }
    model_dir.join("Exp3").join("爱心眼.exp3.json").is_file()
        && model_dir.join("Animation").join("IDLE.motion3.json").is_file()
}

fn find_first_model3_json(dir: &Path) -> Option<PathBuf> {
    let mut stack = vec![dir.to_path_buf()];
    let mut found = Vec::new();
    while let Some(cur) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&cur) else { continue };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if p
                .file_name()
                .and_then(|s| s.to_str())
                .map(|s| s.to_lowercase().ends_with(".model3.json"))
                .unwrap_or(false)
            {
                found.push(p);
            }
        }
    }
    found.sort();
    found.into_iter().next()
}

fn has_traversal_segment(normalized: &str) -> bool {
    if normalized.starts_with('/') || normalized.starts_with('\\') {
        return true;
    }
    for part in normalized.split('/') {
        if part == ".." || part.contains(':') {
            return true;
        }
    }
    false
}

fn safe_join(base: &Path, rel: &str) -> Option<PathBuf> {
    let mut out = base.to_path_buf();
    for comp in Path::new(&rel.replace('\\', "/")).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(out)
}

fn find_common_root_folder(entries: &[String]) -> Option<String> {
    let mut candidate: Option<String> = None;
    for raw in entries {
        let trimmed = raw.trim_start_matches('/');
        let slash = trimmed.find('/')?;
        if slash == 0 {
            return None;
        }
        let root = trimmed[..=slash].to_string();
        match &candidate {
            None => candidate = Some(root),
            Some(c) if c != &root => return None,
            _ => {}
        }
    }
    candidate
}

pub(super) fn sanitize_slug(primary: &str, fallback: &str) -> String {
    let raw = if primary.trim().is_empty() { fallback } else { primary };
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .map(|c| if c.is_whitespace() { '-' } else { c })
        .collect();
    let trimmed = cleaned.trim_matches(|c| c == '-' || c == '.');
    if trimmed.is_empty() {
        "custom-avatar".to_string()
    } else {
        trimmed.to_string()
    }
}

fn uuid_simple() -> String {
    let bytes: [u8; 8] = rand::random();
    hex::encode(bytes)
}

fn urlencoding_decode(input: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(input.len());
    let raw = input.as_bytes();
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' {
            if i + 2 >= raw.len() {
                return None;
            }
            let hex_str = std::str::from_utf8(&raw[i + 1..i + 3]).ok()?;
            let val = u8::from_str_radix(hex_str, 16).ok()?;
            bytes.push(val);
            i += 3;
        } else {
            bytes.push(raw[i]);
            i += 1;
        }
    }
    String::from_utf8(bytes).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    fn create_test_zip(path: &Path, files: &[(&str, &[u8])]) {
        let f = File::create(path).unwrap();
        let mut zw = ZipWriter::new(f);
        let opts = SimpleFileOptions::default();
        for (name, data) in files {
            zw.start_file(*name, opts).unwrap();
            zw.write_all(data).unwrap();
        }
        zw.finish().unwrap();
    }

    #[test]
    fn imports_deepseek_chan_zip_with_utf8_preset_and_strips_wrapper() {
        let tmp = TempDir::new().unwrap();
        let zip_path = tmp.path().join("deepseek.zip");
        let avatars_dir = tmp.path().join("avatars");

        create_test_zip(
            &zip_path,
            &[
                ("大肥鱼/大肥鱼.model3.json", b"{}"),
                ("大肥鱼/大肥鱼.moc3", b"MOC3"),
                ("大肥鱼/大肥鱼.png", b"PNG"),
                ("大肥鱼/Exp3/爱心眼.exp3.json", b"{}"),
                ("大肥鱼/Animation/IDLE.motion3.json", b"{}"),
            ],
        );

        let res = import_avatar_zip(&zip_path, &avatars_dir);
        assert!(res.success, "expected success, got {:?}", res.error);
        assert_eq!(res.avatar_name.as_deref(), Some("deepseek-chan"));
        assert!(res.preset_written);

        let status = get_live2d_status(&avatars_dir, &tmp.path().join("core"), Some("deepseek-chan"));
        let expected_preview = avatar_protocol_url("avatars/deepseek-chan/大肥鱼.png");
        assert_eq!(
            status.avatars.first().and_then(|a| a.preview_image_url.as_deref()),
            Some(expected_preview.as_str())
        );

        let preset = std::fs::read_to_string(avatars_dir.join("deepseek-chan").join("mana-avatar.json")).unwrap();
        assert!(preset.contains("爱心眼"));
        assert!(preset.contains("神宫凉子"));
    }

    #[test]
    fn rejects_zip_traversal_paths() {
        let tmp = TempDir::new().unwrap();
        let zip_path = tmp.path().join("evil.zip");
        let avatars_dir = tmp.path().join("avatars");

        create_test_zip(
            &zip_path,
            &[
                ("../escape.model3.json", b"{}"),
                ("ok.moc3", b"MOC3"),
            ],
        );

        let res = import_avatar_zip(&zip_path, &avatars_dir);
        assert!(!res.success);
        assert!(res.error.unwrap().contains("Unsafe archive entry path"));
    }

    #[test]
    fn scoped_asset_resolver_blocks_traversal() {
        let tmp = TempDir::new().unwrap();
        let avatars = tmp.path().join("avatars");
        let core = tmp.path().join("cubism-core");
        std::fs::create_dir_all(avatars.join("demo")).unwrap();
        std::fs::create_dir_all(&core).unwrap();
        std::fs::write(avatars.join("demo").join("a.model3.json"), "{}").unwrap();
        std::fs::write(tmp.path().join("secret.txt"), "nope").unwrap();

        assert!(resolve_scoped_avatar_asset("avatars/demo/a.model3.json", &avatars, &core).is_some());
        assert!(resolve_scoped_avatar_asset("avatars/../secret.txt", &avatars, &core).is_none());
        assert!(resolve_scoped_avatar_asset("other/secret.txt", &avatars, &core).is_none());
    }
}
