use super::importer::{find_native_cubism_core, get_live2d_status, sanitize_slug};
use crate::commands::AppState;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::{ipc::Response, Emitter, Manager, State, WebviewWindow};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

const PROTOCOL_VERSION: u32 = 1;
const MAX_HEADER: usize = 8_192;
const MAX_EDGE: u32 = 640;
const MAX_MODEL_BYTES: u64 = 64 * 1024 * 1024;
const IDLE: u32 = u32::MAX;

type Result<T> = std::result::Result<T, String>;

#[derive(Default)]
pub struct Sessions {
    next_id: AtomicU64,
    main: Mutex<Option<Session>>,
    companion: Mutex<Option<Session>>,
    import: Mutex<()>,
}

impl Sessions {
    fn slot(&self, window: &WebviewWindow) -> Result<&Mutex<Option<Session>>> {
        match window.label() {
            "main" => Ok(&self.main),
            "companion" => Ok(&self.companion),
            _ => Err("Avatar rendering is unavailable in this window.".into()),
        }
    }
}

struct Session {
    id: u64,
    width: u32,
    height: u32,
    _child: Child,
    stdin: ChildStdin,
    stdout: ChildStdout,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    version: u32,
    ok: bool,
    bytes: usize,
    width: Option<u32>,
    height: Option<u32>,
    next_frame_ms: Option<u32>,
    formats: Option<Vec<String>>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Framing {
    Bust,
    Waist,
    Full,
}

impl Framing {
    fn wire(self) -> &'static str {
        match self {
            Self::Bust => "bust",
            Self::Waist => "waist",
            Self::Full => "full",
        }
    }
}

struct Model {
    format: String,
    path: PathBuf,
    native_core: Option<PathBuf>,
}

fn executable(window: &WebviewWindow) -> Result<PathBuf> {
    let name = if cfg!(windows) {
        "sylphira-embed.exe"
    } else {
        "sylphira-embed"
    };
    let dev_override = if cfg!(debug_assertions) {
        std::env::var_os("MANA_SYLPHIRA_EMBED").map(PathBuf::from)
    } else {
        None
    };
    let resource_dir = window.path().resource_dir().ok();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    dev_override
        .into_iter()
        .chain(
            [resource_dir, exe_dir]
                .into_iter()
                .flatten()
                .map(|root| root.join("sylphira").join(name)),
        )
        .filter_map(|file| file.canonicalize().ok())
        .find(|file| file.is_file())
        .ok_or_else(|| "Use a Mana build that includes the Sylphira renderer.".into())
}

fn scoped_file(root: &Path, file: &Path) -> Result<PathBuf> {
    let root = root.canonicalize().map_err(|err| err.to_string())?;
    let safe = file.canonicalize().map_err(|err| err.to_string())?;
    if !safe.starts_with(root) || !safe.is_file() {
        return Err("Avatar files must come from the installed local library.".into());
    }
    Ok(safe)
}

fn installed_model(state: &AppState, slug: &str) -> Result<Model> {
    let avatars = state.paths.active_avatars_dir();
    let cubism = state.paths.user_cubism_core_dir();
    let avatar = get_live2d_status(&avatars, &cubism, None)
        .avatars
        .into_iter()
        .find(|avatar| avatar.slug == slug)
        .ok_or("That avatar is no longer installed.")?;
    let path = scoped_file(&avatars, &avatars.join(avatar.model3_relative_path))?;
    let (format, native_core) = match avatar.format.as_str() {
        "vrm" => ("vrm", None),
        "live2d" => {
            let file = find_native_cubism_core(&cubism)
                .ok_or("Open Setup and import the native Cubism Core for Live2D playback.")?;
            ("live2d", Some(scoped_file(&cubism, &file)?))
        }
        "png" => ("sprite", None),
        _ => return Err("This avatar uses Mana's built-in renderer.".into()),
    };
    Ok(Model {
        format: format.into(),
        path,
        native_core,
    })
}

impl Session {
    async fn negotiate(
        exe: &Path,
        id: u64,
        width: u32,
        height: u32,
        native_core: Option<&Path>,
    ) -> Result<(Self, Vec<String>)> {
        let mut command = Command::new(exe);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        command.env_clear();
        #[cfg(windows)]
        if let Some(system_root) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", system_root);
        }
        if let Some(core) = native_core {
            command.env("SYLPHIRA_CUBISM_CORE_PATH", core);
        }
        #[cfg(windows)]
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        let mut child = command.spawn().map_err(|_| "Could not start Sylphira.")?;
        let stdin = child
            .stdin
            .take()
            .ok_or("Sylphira did not open its input.")?;
        let stdout = child
            .stdout
            .take()
            .ok_or("Sylphira did not open its output.")?;
        let mut session = Self {
            id,
            width,
            height,
            _child: child,
            stdin,
            stdout,
        };
        let (hello, _) = session
            .exchange(
                json!({"type":"hello", "version":PROTOCOL_VERSION}),
                Duration::from_secs(4),
            )
            .await?;
        let formats = hello
            .formats
            .filter(|_| hello.bytes == 0)
            .ok_or("Sylphira returned an invalid format list.")?;
        Ok((session, formats))
    }

    async fn open(
        exe: &Path,
        id: u64,
        model: &Model,
        width: u32,
        height: u32,
        framing: Framing,
    ) -> Result<(Self, Vec<u8>)> {
        let (mut session, formats) =
            Self::negotiate(exe, id, width, height, model.native_core.as_deref()).await?;
        if !formats.contains(&model.format) {
            return Err("This version of Sylphira cannot render that avatar format.".into());
        }
        let (reply, frame) = session
            .exchange(
                json!({
                    "type":"open", "version":PROTOCOL_VERSION,
                    "format": model.format, "modelPath": model.path,
                    "cubismCorePath": model.native_core,
                    "width": width, "height": height, "framing": framing.wire(),
                }),
                Duration::from_secs(25),
            )
            .await?;
        if frame.is_empty() {
            return Err("Sylphira did not return an initial avatar frame.".into());
        }
        Ok((session, pack_frame(id, &reply, frame)))
    }

    async fn exchange(&mut self, request: Value, deadline: Duration) -> Result<(Reply, Vec<u8>)> {
        tokio::time::timeout(deadline, self.exchange_inner(request))
            .await
            .map_err(|_| "Sylphira stopped responding.".to_string())?
    }

    async fn exchange_inner(&mut self, request: Value) -> Result<(Reply, Vec<u8>)> {
        let body =
            serde_json::to_vec(&request).map_err(|_| "Could not encode the avatar request.")?;
        if body.len() > MAX_HEADER {
            return Err("Sylphira's request is too large.".into());
        }
        let write_error = |_| "Could not send a request to Sylphira.";
        let read_error = |_| "Sylphira closed its frame stream.";
        self.stdin
            .write_u32_le(body.len() as u32)
            .await
            .map_err(write_error)?;
        self.stdin.write_all(&body).await.map_err(write_error)?;
        self.stdin.flush().await.map_err(write_error)?;

        let header_length = self.stdout.read_u32_le().await.map_err(read_error)? as usize;
        if header_length == 0 || header_length > MAX_HEADER {
            return Err("Sylphira returned an invalid frame header.".into());
        }
        let mut header = vec![0; header_length];
        self.stdout
            .read_exact(&mut header)
            .await
            .map_err(read_error)?;
        let reply: Reply = serde_json::from_slice(&header)
            .map_err(|_| "Sylphira returned an invalid frame header.")?;
        if reply.version != PROTOCOL_VERSION || !reply.ok {
            return Err("Sylphira could not render this avatar.".into());
        }
        let mut frame = Vec::new();
        if reply.bytes > 0 {
            if reply.width != Some(self.width)
                || reply.height != Some(self.height)
                || reply.bytes != (self.width * self.height * 4) as usize
            {
                return Err("Sylphira returned unexpected frame dimensions.".into());
            }
            frame.resize(reply.bytes, 0);
            self.stdout
                .read_exact(&mut frame)
                .await
                .map_err(read_error)?;
        }
        Ok((reply, frame))
    }
}

// Fixed-size binary Tauri envelope keeps pixels out of JSON. An unchanged
// frame has zero dimensions and carries only the renderer's next deadline.
fn pack_frame(id: u64, reply: &Reply, frame: Vec<u8>) -> Vec<u8> {
    let mut packet = Vec::with_capacity(20 + frame.len());
    let delay = reply
        .next_frame_ms
        .map(|ms| ms.clamp(50, 60_000))
        .unwrap_or(IDLE);
    let (width, height) = if frame.is_empty() {
        (0u32, 0u32)
    } else {
        (
            reply.width.unwrap_or_default(),
            reply.height.unwrap_or_default(),
        )
    };
    packet.extend_from_slice(&id.to_le_bytes());
    packet.extend_from_slice(&delay.to_le_bytes());
    packet.extend_from_slice(&width.to_le_bytes());
    packet.extend_from_slice(&height.to_le_bytes());
    packet.extend(frame);
    packet
}

#[tauri::command]
pub async fn open_sylphira_avatar(
    window: WebviewWindow,
    state: State<'_, AppState>,
    sessions: State<'_, Sessions>,
    slug: String,
    width: u32,
    height: u32,
    framing: Framing,
) -> Result<Response> {
    let slot = sessions.slot(&window)?;
    if !(1..=MAX_EDGE).contains(&width) || !(1..=MAX_EDGE).contains(&height) {
        return Err("Choose a valid avatar canvas size.".into());
    }
    let model = installed_model(&state, &slug)?;
    let exe = executable(&window)?;
    let mut slot = slot.lock().await;
    slot.take();
    let id = sessions.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (session, frame) = Session::open(&exe, id, &model, width, height, framing).await?;
    *slot = Some(session);
    Ok(Response::new(frame))
}

#[tauri::command]
pub async fn update_sylphira_avatar(
    window: WebviewWindow,
    sessions: State<'_, Sessions>,
    session_id: String,
    state: String,
    open: f32,
    form: f32,
) -> Result<Response> {
    let id = session_id
        .parse::<u64>()
        .map_err(|_| "Invalid avatar session.")?;
    let mut slot = sessions.slot(&window)?.lock().await;
    let session = slot
        .as_mut()
        .filter(|session| session.id == id)
        .ok_or("This avatar session has ended.")?;
    if state.len() > 32 || !open.is_finite() || !form.is_finite() {
        return Err("Invalid avatar input.".into());
    }
    let result = session
        .exchange(
            json!({
                "type":"update", "state":state,
                "open":open.clamp(0.0, 1.0), "form":form.clamp(-1.0, 1.0),
            }),
            Duration::from_secs(4),
        )
        .await;
    match result {
        Ok((reply, frame)) => Ok(Response::new(pack_frame(id, &reply, frame))),
        Err(error) => {
            slot.take();
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn close_sylphira_avatar(
    window: WebviewWindow,
    sessions: State<'_, Sessions>,
    session_id: String,
) -> Result<()> {
    let id = session_id
        .parse::<u64>()
        .map_err(|_| "Invalid avatar session.")?;
    let mut slot = sessions.slot(&window)?.lock().await;
    if slot.as_ref().is_some_and(|session| session.id == id) {
        slot.take();
    }
    Ok(())
}

#[tauri::command]
pub async fn get_sylphira_formats(
    window: WebviewWindow,
    sessions: State<'_, Sessions>,
) -> Result<Vec<String>> {
    if window.label() != "main" {
        return Err("Check avatar formats from Mana's main window.".into());
    }
    let _import = sessions.import.lock().await;
    let exe = executable(&window)?;
    let (_, formats) = Session::negotiate(&exe, 0, 1, 1, None).await?;
    Ok(formats)
}

#[tauri::command]
pub async fn import_vrm_avatar(
    window: WebviewWindow,
    state: State<'_, AppState>,
    sessions: State<'_, Sessions>,
    source_path: String,
) -> Result<String> {
    if window.label() != "main" {
        return Err("Import avatars from Mana's main window.".into());
    }
    let _import = sessions.import.lock().await;
    let source = PathBuf::from(source_path);
    if !source
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("vrm"))
    {
        return Err("Choose a .vrm file.".into());
    }
    let exe = executable(&window)?;
    let root = state.paths.user_avatars_dir();
    tokio::fs::create_dir_all(&root)
        .await
        .map_err(|err| err.to_string())?;
    let stage = tempfile::Builder::new()
        .prefix(".vrm-")
        .tempdir_in(&root)
        .map_err(|err| err.to_string())?;
    let mut input = tokio::fs::File::open(&source)
        .await
        .map_err(|_| "Could not read the selected avatar.")?
        .take(MAX_MODEL_BYTES + 1);
    let model_file = stage.path().join("model.vrm");
    let mut output = tokio::fs::File::create(&model_file)
        .await
        .map_err(|err| err.to_string())?;
    let size = tokio::io::copy(&mut input, &mut output)
        .await
        .map_err(|err| err.to_string())?;
    if size == 0 || size > MAX_MODEL_BYTES {
        return Err("Choose a VRM model up to 64 MiB.".into());
    }
    output.flush().await.map_err(|err| err.to_string())?;
    drop(output);
    let model = Model {
        format: "vrm".into(),
        path: scoped_file(&root, &model_file)?,
        native_core: None,
    };
    let (renderer, _) = Session::open(&exe, 0, &model, 64, 64, Framing::Full).await?;
    drop(renderer);

    let name = source
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("vrm-avatar");
    let base = sanitize_slug(name, "vrm-avatar")
        .chars()
        .take(80)
        .collect::<String>();
    let mut slug = base.clone();
    for suffix in 2.. {
        if !root.join(&slug).exists() {
            break;
        }
        slug = format!("{base}-{suffix}");
    }
    tokio::fs::rename(stage.path(), root.join(&slug))
        .await
        .map_err(|err| err.to_string())?;
    let mut settings = state
        .settings
        .lock()
        .map_err(|_| "Could not read avatar settings.")?;
    let mut next = settings.clone();
    next.active_avatar_slug = Some(slug.clone());
    if let Err(error) = next.save(&state.paths.v2_settings_path()) {
        let _ = std::fs::remove_dir_all(root.join(&slug));
        return Err(error);
    }
    *settings = next;
    let _ = window.emit("live2d-updated", ());
    Ok(slug)
}
