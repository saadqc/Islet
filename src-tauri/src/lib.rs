use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager};
use tokio::{
    sync::{mpsc, oneshot},
    time,
};
mod desktop;
#[cfg(target_os = "macos")]
mod dock;
mod file_clipboard;
#[cfg(target_os = "macos")]
mod mac_window;
mod recent;
mod updater;

type Reply = Result<Value, String>;
const HOST_DISCONNECTED: &str = "{\"code\":\"HOST_DISCONNECTED\",\"message\":\"Islet's file service stopped. Copy any unsaved changes, then reopen Islet to reconnect.\"}";
const HOST_TIMEOUT: &str =
    "{\"code\":\"HOST_TIMEOUT\",\"message\":\"The host operation timed out.\"}";
const HOST_REQUEST_QUEUE_SIZE: usize = 16;
type PendingRequests = Mutex<Option<HashMap<u64, oneshot::Sender<Reply>>>>;

enum HostWrite {
    Request {
        id: u64,
        line: String,
        deadline: time::Instant,
    },
    Shutdown,
}

struct PendingRequest<'a> {
    requests: &'a PendingRequests,
    id: u64,
}

impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        if let Some(waiters) = self.requests.lock().unwrap().as_mut() {
            waiters.remove(&self.id);
        }
    }
}

fn disconnect_waiters(pending: &PendingRequests) {
    let waiters = pending.lock().unwrap().take();
    for (_, waiter) in waiters.into_iter().flatten() {
        let _ = waiter.send(Err(HOST_DISCONNECTED.into()));
    }
}

fn write_host_requests(
    mut input: impl Write,
    mut queue: mpsc::Receiver<HostWrite>,
    pending: &PendingRequests,
) {
    while let Some(message) = queue.blocking_recv() {
        let line = match message {
            HostWrite::Request { id, line, deadline } => {
                // An expired or abandoned request can be skipped before the first byte is sent.
                if deadline <= time::Instant::now()
                    || !pending
                        .lock()
                        .unwrap()
                        .as_ref()
                        .is_some_and(|waiters| waiters.contains_key(&id))
                {
                    continue;
                }
                line
            }
            HostWrite::Shutdown => "{\"id\":0,\"operation\":\"app.close\",\"payload\":{}}\n".into(),
        };
        if input
            .write_all(line.as_bytes())
            .and_then(|_| input.flush())
            .is_err()
        {
            break;
        }
    }
    disconnect_waiters(pending);
}

struct HostState {
    input: mpsc::Sender<HostWrite>,
    child: Mutex<Child>,
    pending: Arc<PendingRequests>,
    next: AtomicU64,
    initial_args: Vec<String>,
}
impl HostState {
    fn start(app: tauri::AppHandle) -> Result<Self, String> {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
        let debug = cfg!(debug_assertions);
        let runtime = if debug {
            manifest.join("resources/runtime")
        } else {
            resources.join("resources/runtime")
        };
        let helper = if debug {
            manifest.join("../remote-helper/host.mjs")
        } else {
            resources.join("_up_/remote-helper/host.mjs")
        };
        let bundled_node = runtime.join(if cfg!(windows) { "node.exe" } else { "node" });
        let node = if bundled_node.is_file() {
            bundled_node
        } else if debug {
            PathBuf::from(std::env::var("ISLET_NODE").unwrap_or_else(|_| "node".into()))
        } else {
            return Err(
                "The bundled Node runtime is missing. Rebuild with npm run runtime:setup.".into(),
            );
        };
        let modules = if runtime.join("node_modules").is_dir() {
            runtime.join("node_modules")
        } else {
            manifest.join("../node_modules")
        };
        let mut child = Command::new(node)
            .arg(helper)
            .env(
                "ISLET_CLI_SCRIPT",
                if debug {
                    manifest.join("../scripts/islet.mjs")
                } else {
                    resources.join("_up_/scripts/islet.mjs")
                },
            )
            .env("ISLET_RUNTIME_DIR", modules)
            .env(
                "ISLET_REMOTE_PACKAGE_DIR",
                if debug {
                    manifest.join("resources/remote")
                } else {
                    resources.join("resources/remote")
                },
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| format!("Could not start the Islet file host: {e}"))?;
        let input = child.stdin.take().ok_or("Host input unavailable")?;
        let stdout = child.stdout.take().ok_or("Host output unavailable")?;
        let pending = Arc::new(Mutex::new(Some(HashMap::new())));
        let writer_pending = pending.clone();
        let (input_sender, input_queue) = mpsc::channel(HOST_REQUEST_QUEUE_SIZE);
        std::thread::Builder::new()
            .name("islet-host-writer".into())
            .spawn(move || write_host_requests(input, input_queue, &writer_pending))
            .map_err(|e| format!("Could not start the Islet file host writer: {e}"))?;
        let reader_pending = pending.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if let Some(event) = message.get("event").and_then(Value::as_str) {
                    let payload = message.get("payload").cloned().unwrap_or(Value::Null);
                    let _ = app.emit(event, payload);
                } else if let Some(id) = message.get("id").and_then(Value::as_u64) {
                    let waiter = reader_pending
                        .lock()
                        .unwrap()
                        .as_mut()
                        .and_then(|waiters| waiters.remove(&id));
                    if let Some(waiter) = waiter {
                        let result = if let Some(error) = message.get("error") {
                            Err(error.to_string())
                        } else {
                            Ok(message.get("result").cloned().unwrap_or(Value::Null))
                        };
                        let _ = waiter.send(result);
                    }
                }
            }
            disconnect_waiters(&reader_pending);
        });
        Ok(Self {
            input: input_sender,
            child: Mutex::new(child),
            pending,
            next: AtomicU64::new(1),
            initial_args: std::env::args().skip(1).collect(),
        })
    }
    async fn request(&self, operation: String, payload: Value) -> Reply {
        self.request_before(
            operation,
            payload,
            time::Instant::now() + Duration::from_secs(190),
        )
        .await
    }

    async fn request_before(
        &self,
        operation: String,
        payload: Value,
        deadline: time::Instant,
    ) -> Reply {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, mut rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap()
            .as_mut()
            .ok_or(HOST_DISCONNECTED)?
            .insert(id, tx);
        let _pending = PendingRequest {
            requests: &self.pending,
            id,
        };
        time::timeout_at(deadline, async {
            let slot = tokio::select! {
                receipt = &mut rx => return receipt.unwrap_or_else(|_| Err(HOST_DISCONNECTED.into())),
                slot = self.input.reserve() => slot.map_err(|_| HOST_DISCONNECTED.to_owned())?,
            };
            let line = json!({"id":id,"operation":operation,"payload":payload}).to_string() + "\n";
            slot.send(HostWrite::Request { id, line, deadline });
            rx.await.unwrap_or_else(|_| Err(HOST_DISCONNECTED.into()))
        })
        .await
        .unwrap_or_else(|_| Err(HOST_TIMEOUT.into()))
    }

    fn shutdown(&self, grace: Duration) {
        let _ = self.input.try_send(HostWrite::Shutdown);
        let deadline = Instant::now() + grace;
        let Ok(mut child) = self.child.try_lock() else {
            return;
        };
        while let Ok(None) = child.try_wait() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                let _ = child.kill();
                return;
            }
            std::thread::sleep(remaining.min(Duration::from_millis(100)));
        }
    }
}

#[tauri::command]
async fn host_request(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, HostState>,
    operation: String,
    payload: Option<Value>,
) -> Reply {
    let mut p = payload.unwrap_or_else(|| json!({}));
    if operation.starts_with("updater.") {
        return updater::handle(&app, window.label(), &operation, p).await;
    }
    if app.state::<Arc<updater::Service>>().preparing()
        && !matches!(operation.as_str(), "session.save" | "session.register")
    {
        return Err("Islet is preparing to restart. Try again after the update.".into());
    }
    if let Some(object) = p.as_object_mut() {
        object
            .entry("clientId")
            .or_insert_with(|| json!(window.label()));
    }
    if operation.starts_with("desktop.") {
        return tauri::async_runtime::spawn_blocking(move || desktop::handle(&operation, &p))
            .await
            .map_err(|e| e.to_string())?;
    }
    if operation == "dialog.open" || operation == "dialog.save" {
        let op = operation.clone();
        return tauri::async_runtime::spawn_blocking(move || {
            let mut dialog = rfd::FileDialog::new()
                .set_title(p.get("title").and_then(Value::as_str).unwrap_or("Islet"));
            if let Some(directory) = p.get("defaultPath").and_then(Value::as_str) {
                dialog = dialog.set_directory(directory);
            }
            if op == "dialog.save" {
                if let Some(name) = p.get("defaultName").and_then(Value::as_str) {
                    dialog = dialog.set_file_name(name);
                }
                return Ok(dialog
                    .save_file()
                    .map(|p| json!(p.to_string_lossy()))
                    .unwrap_or(Value::Null));
            }
            let directory = p.get("directory").and_then(Value::as_bool).unwrap_or(false);
            let multiple = p.get("multiple").and_then(Value::as_bool).unwrap_or(false);
            if multiple {
                let result = if directory {
                    dialog.pick_folders()
                } else {
                    dialog.pick_files()
                };
                Ok(result
                    .map(|files| {
                        json!(files
                            .iter()
                            .map(|p| p.to_string_lossy().to_string())
                            .collect::<Vec<_>>())
                    })
                    .unwrap_or(Value::Null))
            } else {
                let result = if directory {
                    dialog.pick_folder()
                } else {
                    dialog.pick_file()
                };
                Ok(result
                    .map(|p| json!(p.to_string_lossy()))
                    .unwrap_or(Value::Null))
            }
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    if operation == "app.windowId" {
        return Ok(json!(window.label()));
    }
    if operation == "app.openRecent" {
        return recent::open(
            app,
            p.get("id")
                .and_then(Value::as_str)
                .ok_or("Choose a recent project")?,
        )
        .await;
    }
    #[cfg(debug_assertions)]
    if operation == "app.testWindow" {
        let target = p
            .get("windowId")
            .and_then(Value::as_str)
            .unwrap_or(window.label());
        let target = app
            .get_webview_window(target)
            .ok_or("Test window not found")?;
        if p.get("focus").and_then(Value::as_bool) == Some(true) {
            let _ = target.show();
            target.set_focus().map_err(|e| e.to_string())?;
        }
        if p.get("close").and_then(Value::as_bool) == Some(true) {
            target.close().map_err(|e| e.to_string())?;
        }
        return Ok(json!({"title":target.title().map_err(|e| e.to_string())?}));
    }
    #[cfg(all(debug_assertions, target_os = "macos"))]
    if operation == "app.testDock" {
        let action = p
            .get("action")
            .and_then(Value::as_u64)
            .map(|value| value as usize);
        let (tx, rx) = oneshot::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(dock::inspect(action));
        })
        .map_err(|e| e.to_string())?;
        return rx.await.map_err(|e| e.to_string());
    }
    if operation == "app.initialArgs" {
        return Ok(json!(state.initial_args));
    }
    if operation == "app.openExternal" {
        let url = p
            .get("url")
            .and_then(Value::as_str)
            .ok_or("A URL is required")?;
        if !(url.starts_with("https://")
            || url.starts_with("http://")
            || url.starts_with("mailto:"))
        {
            return Err("External URL scheme is blocked.".into());
        }
        let command = if cfg!(target_os = "macos") {
            "open"
        } else if cfg!(target_os = "windows") {
            "explorer"
        } else {
            "xdg-open"
        };
        Command::new(command)
            .arg(url)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(json!(true));
    }
    if operation == "app.newWindow" {
        return Ok(json!({"windowId":new_window(&app).await?}));
    }
    if operation == "app.activateWindow" {
        window.unminimize().map_err(|e| e.to_string())?;
        window.show().map_err(|e| e.to_string())?;
        #[cfg(target_os = "macos")]
        app.run_on_main_thread(|| {
            if let Some(mtm) = objc2_foundation::MainThreadMarker::new() {
                // Keep activation available on Islet's macOS 13 deployment target.
                #[allow(deprecated)]
                objc2_app_kit::NSApplication::sharedApplication(mtm)
                    .activateIgnoringOtherApps(true);
            }
        })
        .map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
        return Ok(json!(true));
    }
    let update_menu = matches!(
        operation.as_str(),
        "recents.record" | "recents.list" | "app.registerWindow"
    );
    if operation == "app.registerWindow" {
        let title = p
            .get("firstFolder")
            .and_then(Value::as_str)
            .unwrap_or("Islet");
        window.set_title(title).map_err(|e| e.to_string())?;
    }
    let result = state.request(operation, p).await;
    if update_menu {
        recent::refresh(&app).await;
    }
    result
}

async fn new_window(app: &tauri::AppHandle) -> Result<String, String> {
    let state = app.state::<HostState>();
    let label = format!(
        "workspace-{:x}-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos(),
        state.next.fetch_add(1, Ordering::Relaxed)
    );
    let builder =
        tauri::WebviewWindowBuilder::new(app, &label, tauri::WebviewUrl::App("index.html".into()))
            .title("Islet")
            .inner_size(1280.0, 820.0)
            .min_inner_size(700.0, 450.0);
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Transparent)
        .hidden_title(true)
        .visible(false);
    let window = builder.build().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    mac_window::show(&window).map_err(|e| e.to_string())?;
    state
        .request("app.reserveWindow".into(), json!({"windowId":label}))
        .await?;
    Ok(label)
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .on_window_event(|window, event| {
            let operation = match event {
                tauri::WindowEvent::Destroyed => {
                    Some(("app.unregisterWindow", json!({"windowId":window.label()})))
                }
                tauri::WindowEvent::Focused(focused) => Some((
                    "app.focusWindow",
                    json!({"windowId":window.label(),"focused":focused}),
                )),
                _ => None,
            };
            if let Some((operation, payload)) = operation {
                let handle = window.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(state) = handle.try_state::<HostState>() {
                        let _ = state.request(operation.into(), payload).await;
                    }
                });
            }
        })
        .on_page_load(|_webview, _payload| {
            #[cfg(debug_assertions)]
            if _payload.event() == tauri::webview::PageLoadEvent::Finished {
                if let Ok(file) = std::env::var("ISLET_NATIVE_TEST_SCRIPT") {
                    if let Ok(script) = std::fs::read_to_string(file) {
                        let _ = _webview.eval(script);
                    }
                }
            }
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            if let Err(error) = dock::install() {
                eprintln!("Dock recent projects unavailable: {error}");
            }
            let state = HostState::start(app.handle().clone()).map_err(std::io::Error::other)?;
            app.manage(state);
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                mac_window::show(&window)?;
                #[cfg(not(target_os = "macos"))]
                window.show()?;
            }
            updater::start(app.handle());
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    let _ = handle
                        .state::<HostState>()
                        .request("ping".into(), json!({}))
                        .await;
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![host_request])
        .build(tauri::generate_context!())
        .expect("Could not initialize Islet")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = &event {
                let paths: Vec<String> = urls
                    .iter()
                    .filter_map(|url| url.to_file_path().ok())
                    .map(|file| file.to_string_lossy().to_string())
                    .collect();
                if !paths.is_empty() {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Some(state) = app.try_state::<HostState>() {
                            if let Ok(result) = state
                                .request("app.openPaths".into(), json!({"paths":paths}))
                                .await
                            {
                                if let Some(window) = result
                                    .get("windowId")
                                    .and_then(Value::as_str)
                                    .and_then(|id| app.get_webview_window(id))
                                {
                                    let _ = window.show();
                                    let _ = window.set_focus();
                                }
                            }
                        }
                    });
                }
            }
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app.try_state::<HostState>() {
                    state.shutdown(Duration::from_secs(3));
                }
            }
        });
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::ChildStdin;

    fn idle_helper(capacity: usize) -> (HostState, ChildStdin, mpsc::Receiver<HostWrite>) {
        let mut child = Command::new("/bin/sleep")
            .arg("30")
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let (input, queue) = mpsc::channel(capacity);
        (
            HostState {
                input,
                child: Mutex::new(child),
                pending: Arc::new(Mutex::new(Some(HashMap::new()))),
                next: AtomicU64::new(1),
                initial_args: Vec::new(),
            },
            stdin,
            queue,
        )
    }

    #[tokio::test]
    async fn queued_requests_expire_or_cancel_before_the_writer_can_send_them() {
        let (state, _stdin, queue) = idle_helper(2);
        let deadline = time::Instant::now() + Duration::from_millis(50);
        let (queued, canceled, waiting) = tokio::join!(
            state.request_before("queued".into(), Value::Null, deadline),
            time::timeout(
                Duration::from_millis(10),
                state.request("canceled".into(), Value::Null)
            ),
            state.request_before("waiting".into(), Value::Null, deadline),
        );
        let HostState {
            input,
            pending,
            child,
            ..
        } = state;
        let mut child = child.into_inner().unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
        assert_eq!(queued.unwrap_err(), HOST_TIMEOUT);
        assert_eq!(waiting.unwrap_err(), HOST_TIMEOUT);
        assert!(canceled.is_err());
        assert_eq!(
            input.capacity(),
            0,
            "both initial requests entered the writer queue"
        );
        assert!(pending.lock().unwrap().as_ref().unwrap().is_empty());
        drop(input);
        let bytes = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            write_host_requests(&mut bytes, queue, &pending);
            bytes
        })
        .join()
        .unwrap();
        assert!(
            bytes.is_empty(),
            "expired or canceled request reached the helper"
        );
    }

    #[tokio::test]
    async fn full_helper_pipe_does_not_prevent_request_timeout_or_shutdown() {
        let (state, stdin, queue) = idle_helper(1);
        let pending = state.pending.clone();
        let writer = std::thread::spawn(move || write_host_requests(stdin, queue, &pending));
        let result = state
            .request_before(
                "large".into(),
                Value::String("x".repeat(4 * 1024 * 1024)),
                time::Instant::now() + Duration::from_millis(500),
            )
            .await;
        let start = Instant::now();
        state.shutdown(Duration::from_millis(100));
        let status = state.child.lock().unwrap().wait().unwrap();
        writer.join().unwrap();
        assert_eq!(result.unwrap_err(), HOST_TIMEOUT);
        assert!(start.elapsed() < Duration::from_secs(2));
        assert!(!status.success());
    }
}
