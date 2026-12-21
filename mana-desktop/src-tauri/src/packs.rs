use crate::commands::AppState;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_AUDIO: u64 = 256 * 1024;
const MAX_PACKS: usize = 16;
type Result<T> = std::result::Result<T, String>;

#[derive(Deserialize, Serialize, Debug)]
#[serde(rename_all = "lowercase", try_from = "String")]
enum Action {
    Nod,
    Shake,
    Tilt,
    Hop,
}

impl TryFrom<String> for Action {
    type Error = &'static str;
    fn try_from(s: String) -> std::result::Result<Self, Self::Error> {
        match s.as_str() {
            "nod" => Ok(Self::Nod),
            "shake" => Ok(Self::Shake),
            "tilt" => Ok(Self::Tilt),
            "hop" => Ok(Self::Hop),
            _ => Err("Unknown action"),
        }
    }
}

fn nonempty<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<String, D::Error> {
    let value = String::deserialize(d)?;
    if value.trim().is_empty() || value.trim() != value {
        return Err(serde::de::Error::custom("Expected nonempty trimmed string"));
    }
    Ok(value)
}

#[derive(Deserialize, Serialize, Debug)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u8,
    name: String,
    #[serde(default, deserialize_with = "nonempty")]
    avatar: String,
    #[serde(default)]
    actions: Vec<Action>,
    #[serde(default, deserialize_with = "nonempty")]
    voice: String,
}

#[derive(Serialize, Debug)]
struct Entry {
    id: String,
    manifest: Option<Manifest>,
    revision: String,
    error: Option<String>,
}
#[derive(Serialize)]
pub struct Catalog {
    root: String,
    entries: Vec<Entry>,
}

fn identifier(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}
fn io(e: std::io::Error) -> String {
    e.to_string()
}

fn checked(path: &Path, parent: &Path, dir: bool) -> Result<PathBuf> {
    let meta = fs::symlink_metadata(path).map_err(io)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err("Reparse points forbidden".into());
        }
    }
    if meta.is_symlink() || (if dir { !meta.is_dir() } else { !meta.is_file() }) {
        return Err("Expected ordinary folder or file without links".into());
    }
    let real = path.canonicalize().map_err(io)?;
    if real.parent() != Some(parent) {
        return Err("Outside pack boundary".into());
    }
    Ok(real)
}

#[cfg(windows)]
fn open_asset(root: &Path, name: &str) -> Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ};
    let file = fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(root.join(name))
        .map_err(io)?;
    validate_handle(&file, &root.join(name))?;
    Ok(file)
}

#[cfg(windows)]
fn validate_handle(file: &fs::File, expected: &Path) -> Result<()> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::*;
    let handle = file.as_raw_handle();
    let mut path = vec![0u16; 32768];
    // SAFETY: file owns the live handle and both output buffers are valid for these calls.
    let (info, len) = unsafe {
        let mut info = std::mem::zeroed();
        if GetFileInformationByHandle(handle, &mut info) == 0 {
            return Err(io(std::io::Error::last_os_error()));
        }
        let len = GetFinalPathNameByHandleW(handle, path.as_mut_ptr(), path.len() as u32, 0);
        (info, len as usize)
    };
    if info.nNumberOfLinks != 1
        || info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) != 0
        || len == 0
        || len >= path.len()
        || PathBuf::from(std::ffi::OsString::from_wide(&path[..len])) != expected
    {
        return Err("Linked or misplaced pack file".into());
    }
    Ok(())
}

#[cfg(unix)]
fn open_asset(root: &Path, name: &str) -> Result<fs::File> {
    use std::os::unix::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawFd, FromRawFd},
    };
    let data = root
        .parent()
        .and_then(Path::parent)
        .ok_or("Invalid pack root")?;
    let mut file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(data)
        .map_err(io)?;
    // Anchor every lookup to its open parent so a renamed folder cannot redirect reads.
    for component in root
        .strip_prefix(data)
        .unwrap()
        .iter()
        .chain(std::iter::once(std::ffi::OsStr::new(name)))
    {
        let part = std::ffi::CString::new(component.as_bytes()).map_err(|_| "Invalid component")?;
        let flags =
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK | libc::O_NOCTTY;
        // SAFETY: parent and C string remain live, and the new descriptor has a single owner.
        let fd = unsafe { libc::openat(file.as_raw_fd(), part.as_ptr(), flags) };
        if fd < 0 {
            return Err(io(std::io::Error::last_os_error()));
        }
        file = unsafe { fs::File::from_raw_fd(fd) };
    }
    let meta = file.metadata().map_err(io)?;
    let current = fs::symlink_metadata(root.join(name)).map_err(io)?;
    if !meta.is_file()
        || meta.nlink() != 1
        || (meta.dev(), meta.ino()) != (current.dev(), current.ino())
    {
        return Err("Linked or misplaced pack file".into());
    }
    Ok(file)
}

fn read(root: &Path, name: &str, limit: u64) -> Result<Vec<u8>> {
    let file = open_asset(root, name)?;
    if file.metadata().map_err(io)?.len() > limit {
        return Err(format!("{name} exceeds {limit} bytes"));
    }
    let mut bytes = vec![];
    file.take(limit + 1).read_to_end(&mut bytes).map_err(io)?;
    if bytes.len() as u64 > limit {
        return Err(format!("{name} exceeds {limit} bytes"));
    }
    Ok(bytes)
}

// Only canonical 16 kHz mono PCM16 with no extra chunks or compressed data.
fn wav(b: &[u8]) -> bool {
    let word = |i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap()) as usize;
    b.len() >= 46
        && b.len() % 2 == 0
        && &b[..4] == b"RIFF"
        && word(4) == b.len() - 8
        && &b[8..16] == b"WAVEfmt "
        && word(16) == 16
        && word(20) == 65537
        && word(24) == 16000
        && word(28) == 32000
        && word(32) == 0x100002
        && &b[36..40] == b"data"
        && word(40) == b.len() - 44
}

fn load(base: &Path, id: &str) -> Result<(Manifest, String, Vec<u8>)> {
    if !identifier(id) {
        return Err("Use letters, digits, - or _ for the folder name".into());
    }
    let root = checked(&base.join(id), base, true)?;
    let json = read(&root, "manifest.json", 8192).map_err(|e| format!("manifest.json: {e}"))?;
    // Deserialize directly to preserve duplicate field errors.
    if json.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err("Manifest must be a JSON object".into());
    }
    let m: Manifest = serde_json::from_slice(&json).map_err(|e| e.to_string())?;
    if m.version != 1
        || m.name.trim().is_empty()
        || m.name.len() > 80
        || m.name.chars().any(char::is_control)
    {
        return Err("Expected version 1 and a printable name (1-80 bytes)".into());
    }
    if !m.avatar.is_empty() && !identifier(&m.avatar) {
        return Err("Invalid installed avatar slug".into());
    }
    if m.actions.len() > 8 {
        return Err("Maximum 8 actions".into());
    }
    if m.voice.is_empty() && m.avatar.is_empty() && m.actions.is_empty() {
        return Err("Empty pack".into());
    }
    if !m.voice.is_empty() && m.voice != "reaction.wav" {
        return Err("Only reaction.wav is allowed".into());
    }
    for item in fs::read_dir(&root).map_err(io)? {
        let name = item.map_err(io)?.file_name();
        if name != "manifest.json" && (m.voice.is_empty() || name != "reaction.wav") {
            return Err(format!("Unexpected entry: {}", name.to_string_lossy()));
        }
    }
    let mut audio = vec![];
    if !m.voice.is_empty() {
        audio = read(&root, "reaction.wav", MAX_AUDIO).map_err(|e| format!("reaction.wav: {e}"))?;
        if !wav(&audio) {
            return Err("Expected standard 16 kHz mono PCM16 WAV".into());
        }
    }
    let revision = hex::encode(
        Sha256::new()
            .chain_update(json)
            .chain_update(&audio)
            .finalize(),
    );
    Ok((m, revision, audio))
}

fn base(data: &Path) -> Result<PathBuf> {
    fs::create_dir_all(data).map_err(io)?;
    let parent = data.canonicalize().map_err(io)?;
    let root = parent.join("content-packs");
    if !root.exists() {
        fs::create_dir(&root).map_err(io)?;
    }
    checked(&root, &parent, true)
}

fn scan(data: &Path) -> Result<Catalog> {
    let root = base(data)?;
    let mut entries = vec![];
    let mut ids = std::collections::HashSet::new();
    for item in fs::read_dir(&root).map_err(io)? {
        if entries.len() >= MAX_PACKS {
            return Err("Maximum 16 content pack folders".into());
        }
        let id = item.map_err(io)?.file_name().to_string_lossy().into_owned();
        if !ids.insert(id.to_ascii_lowercase()) {
            return Err("Duplicate pack ID".into());
        }
        entries.push(match load(&root, &id) {
            Ok((manifest, revision, _)) => Entry {
                id,
                manifest: Some(manifest),
                revision,
                error: None,
            },
            Err(error) => Entry {
                id,
                manifest: None,
                revision: String::new(),
                error: Some(error),
            },
        });
    }
    entries.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(Catalog {
        root: data.join("content-packs").display().to_string(),
        entries,
    })
}

#[tauri::command]
pub async fn content_packs(state: tauri::State<'_, AppState>) -> Result<Catalog> {
    let data = state.paths.user_data_dir.clone();
    let paths = state.paths.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut catalog = scan(&data)?;
        let mut status = None;
        for entry in &mut catalog.entries {
            if let Some(m) = &entry.manifest {
                if !m.avatar.is_empty() {
                    let installed = status.get_or_insert_with(|| {
                        crate::live2d::importer::get_live2d_status(
                            &paths.active_avatars_dir(),
                            &paths.user_cubism_core_dir(),
                            None,
                        )
                    });
                    if !installed.avatars.iter().any(|a| a.slug == m.avatar) {
                        entry.error = Some(format!("Avatar not installed: {}", m.avatar));
                    }
                }
            }
        }
        Ok(catalog)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pack_audio(
    state: tauri::State<'_, AppState>,
    id: String,
    revision: String,
) -> Result<tauri::ipc::Response> {
    let data = state.paths.user_data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (_, hash, bytes) = load(&base(&data)?, &id)?;
        if hash != revision || bytes.is_empty() {
            return Err("Reaction changed".to_string());
        }
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    const GOOD: &str = r#"{"version":1,"name":"Winter","avatar":"snow","actions":["nod"]}"#;
    fn fixture() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let root = base(tmp.path()).unwrap().join("winter");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("manifest.json"), GOOD).unwrap();
        (tmp, root)
    }
    #[test]
    fn add_update_invalid_remove() {
        let (tmp, root) = fixture();
        let entry = || scan(tmp.path()).unwrap().entries.pop().unwrap();
        let first = entry();
        assert!(first.error.is_none());
        fs::write(root.join("manifest.json"), GOOD.replace("nod", "hop")).unwrap();
        assert_ne!(first.revision, entry().revision);
        fs::write(root.join("manifest.json"), "{}").unwrap();
        assert!(entry().error.is_some());
        fs::remove_dir_all(root).unwrap();
        assert!(scan(tmp.path()).unwrap().entries.is_empty());
    }
    #[test]
    fn strict_schema() {
        let (tmp, root) = fixture();
        for value in [
            GOOD.replace("1", "2"),
            GOOD.replace("nod", "run"),
            GOOD.replace("snow", "../evil"),
            GOOD.replace("Winter", " "),
            GOOD.replace("{", r#"{"script":"evil","#),
            GOOD.replace("{", r#"{"version":1,"#),
            r#"{"version":1,"name":"empty"}"#.to_string(),
            GOOD.replace(r#""nod""#, &vec![r#""nod""#; 9].join(",")),
        ] {
            fs::write(root.join("manifest.json"), &value).unwrap();
            assert!(
                scan(tmp.path()).unwrap().entries[0].error.is_some(),
                "{value}"
            );
        }
    }
    #[test]
    fn reject_paths_and_archives() {
        let (tmp, root) = fixture();
        for path in [
            "../x.wav",
            r"..\x.wav",
            "/x.wav",
            r"C:\x.wav",
            "http://evil",
            "clip.js",
            "clip.zip",
            "reaction.wav:stream",
        ] {
            let doc = serde_json::json!({"version":1,"name":"Test","voice":path});
            fs::write(root.join("manifest.json"), doc.to_string()).unwrap();
            assert!(scan(tmp.path()).unwrap().entries[0]
                .error
                .as_ref()
                .unwrap()
                .contains("Only reaction.wav"));
            assert!(load(root.parent().unwrap(), path).is_err());
        }
        fs::write(root.join("manifest.json"), GOOD).unwrap();
        fs::write(root.join("payload.zip"), []).unwrap();
        assert!(scan(tmp.path()).unwrap().entries[0].error.is_some());
    }
    #[test]
    fn bounded_audio_and_revision() {
        let (tmp, root) = fixture();
        let error = || {
            scan(tmp.path())
                .unwrap()
                .entries
                .pop()
                .unwrap()
                .error
                .unwrap()
        };
        fs::write(root.join("manifest.json"), vec![0; 8193]).unwrap();
        assert!(error().contains("exceeds"));
        fs::write(
            root.join("manifest.json"),
            r#"{"version":1,"name":"Hello","voice":"reaction.wav"}"#,
        )
        .unwrap();
        let path = root.join("reaction.wav");
        fs::File::create(&path)
            .unwrap()
            .set_len(MAX_AUDIO + 1)
            .unwrap();
        assert!(error().contains("exceeds"));
        fs::write(&path, b"RIFF").unwrap();
        assert!(error().contains("PCM16"));
        let mut clip=hex::decode("524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000").unwrap();
        fs::write(&path, &clip).unwrap();
        let hash = || load(root.parent().unwrap(), "winter").unwrap().1;
        let old = hash();
        clip[44] = 1;
        fs::write(&path, &clip).unwrap();
        assert_ne!(old, hash());
        clip[20] = 3;
        assert!(!wav(&clip));
    }
    #[test]
    fn reject_linked_pack() {
        let (tmp, root) = fixture();
        let link = root.parent().unwrap().join("alias");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, &link).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&root)
            .status()
            .unwrap()
            .success());
        assert!(scan(tmp.path()).unwrap().entries[0].error.is_some());
    }
    #[cfg(unix)]
    #[test]
    fn reject_linked_file() {
        let (tmp, root) = fixture();
        let path = root.join("manifest.json");
        let outside = tmp.path().join("outside");
        fs::rename(&path, &outside).unwrap();
        std::os::unix::fs::symlink(outside, path).unwrap();
        assert!(scan(tmp.path()).unwrap().entries[0].error.is_some());
    }

    #[test]
    fn reject_positional_manifest_with_valid_audio() {
        let (tmp, root) = fixture();
        let clip = hex::decode("524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000").unwrap();
        fs::write(root.join("reaction.wav"), clip).unwrap();
        let path = root.join("manifest.json");
        fs::write(&path, r#"{"version":1,"name":"Winter","avatar":"snow","actions":["nod"],"voice":"reaction.wav"}"#).unwrap();
        assert!(scan(tmp.path()).unwrap().entries[0].error.is_none());
        fs::write(path, r#"[1,"Winter","snow",["nod"],"reaction.wav"]"#).unwrap();
        assert!(scan(tmp.path()).unwrap().entries[0].error.is_some());
    }

    #[test]
    fn reject_non_object_and_ambiguous_fields() {
        let (tmp, root) = fixture();
        for value in [
            r#"{"version":1,"name":"x","actions":[{"nod":null}]}"#,
            r#"{"version":1,"name":"x","avatar":"","actions":["nod"]}"#,
            r#"{"version":1,"name":"x","avatar":"snow","voice":""}"#,
            r#"{"version":1,"name":"x","avatar":" ","actions":["hop"]}"#,
            r#"{"version":1,"name":"x","avatar":"snow","avatar":"other"}"#,
        ] {
            fs::write(root.join("manifest.json"), value).unwrap();
            assert!(
                scan(tmp.path()).unwrap().entries[0].error.is_some(),
                "{value}"
            );
        }
    }
    #[test]
    fn hard_links_rejected_before_read() {
        let (tmp, root) = fixture();
        fs::hard_link(root.join("manifest.json"), tmp.path().join("outside")).unwrap();
        assert!(open_asset(&root, "manifest.json").is_err());
        fs::hard_link(root.join("manifest.json"), root.join("reaction.wav")).unwrap();
        assert!(open_asset(&root, "reaction.wav").is_err());
    }
    #[test]
    fn replacement_cannot_redirect_open_handle() {
        let (_tmp, root) = fixture();
        let mut file = open_asset(&root, "manifest.json").unwrap();
        #[cfg(windows)]
        assert!(validate_handle(&file, &root.join("other.json")).is_err());
        let other = root.clone();
        std::thread::spawn(move || {
            // Windows denies replacement while open. Unix keeps the original inode pinned.
            if fs::rename(other.join("manifest.json"), other.join("saved")).is_ok() {
                fs::write(other.join("manifest.json"), "replacement").unwrap();
            }
        })
        .join()
        .unwrap();
        let mut text = String::new();
        file.read_to_string(&mut text).unwrap();
        assert_eq!(text, GOOD);
    }
}
