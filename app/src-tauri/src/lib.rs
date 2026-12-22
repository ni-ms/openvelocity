// OpenVelocity desktop shell: starts the TypeScript engine as a child process,
// hands the UI its loopback port + one-time token, and stops it on exit.
use std::io::Read;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
#[cfg(not(target_os = "macos"))]
use tauri::LogicalSize;
use tauri::{Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const BAR: (f64, f64) = (380.0, 60.0);

/// Shortcuts that work in any app, and the event each one sends to the UI. The UI shows them in its
/// hints (app/src/shortcuts.ts), and native/input.swift does not count them as you taking over.
const SHORTCUTS: [(Modifiers, Code, &str); 6] = [
    (Modifiers::ALT, Code::Space, "ov://toggle-panel"),
    (Modifiers::ALT, Code::KeyD, "ov://draw"),
    (Modifiers::CONTROL.union(Modifiers::ALT), Code::KeyM, "ov://mic"),
    (Modifiers::CONTROL.union(Modifiers::ALT), Code::KeyN, "ov://new-task"),
    (Modifiers::CONTROL.union(Modifiers::ALT), Code::KeyT, "ov://tasks"),
    (Modifiers::CONTROL.union(Modifiers::ALT), Code::KeyS, "ov://settings"),
];

/// Which edges of the window stay put when it changes size.
#[derive(serde::Serialize)]
struct Anchor { up: bool, right: bool }

/// Resize a window (x, y, w, h; y grows downward) inside the visible screen. The edges nearest to the
/// screen's border stay put, so a window in a corner grows out of that corner.
fn resized(f: [f64; 4], screen: [f64; 4], w: f64, h: f64) -> ([f64; 4], Anchor) {
    let (up, right) = (f[1] + f[3] / 2.0 > screen[1] + screen[3] / 2.0, f[0] + f[2] / 2.0 > screen[0] + screen[2] / 2.0);
    let (w, h) = (w.min(screen[2]), h.min(screen[3]));
    let x = if right { f[0] + f[2] - w } else { f[0] };
    let y = if up { f[1] + f[3] - h } else { f[1] };
    let inside = |v: f64, from: f64, size: f64, len: f64| v.min(from + size - len).max(from);
    ([inside(x, screen[0], screen[2], w), inside(y, screen[1], screen[3], h), w, h], Anchor { up, right })
}

/// The size of the page in the panel window: as high as the panel can get and twice as wide, so that it can
/// draw the bar for the left and the right side of the screen next to each other (app/src/Pill.tsx).
const PAGE: (f64, f64) = (960.0, 860.0);

/// The web view inside a window's content view.
#[cfg(target_os = "macos")]
unsafe fn page_view(view: *mut objc2::runtime::AnyObject) -> *mut objc2::runtime::AnyObject {
    use objc2::{class, msg_send, runtime::{AnyObject, Bool}};
    if view.is_null() { return view; }
    unsafe {
        let is: Bool = msg_send![view, isKindOfClass: class!(WKWebView)];
        if is.as_bool() { return view; }
        let subviews: *mut AnyObject = msg_send![view, subviews];
        let count: usize = msg_send![subviews, count];
        (0..count).map(|i| page_view(msg_send![subviews, objectAtIndex: i])).find(|v| !v.is_null()).unwrap_or(std::ptr::null_mut())
    }
}

/// Size and position change in one step on macOS, so the bar does not jump when the panel opens upward.
#[cfg(target_os = "macos")]
fn place(w: &tauri::WebviewWindow, size: (f64, f64), corner: bool, look: bool) -> Option<Anchor> {
    use objc2::{class, msg_send, runtime::AnyObject, Encode, Encoding};
    #[repr(C)] #[derive(Clone, Copy)] struct Pair(f64, f64);
    #[repr(C)] #[derive(Clone, Copy)] struct Point(Pair);
    #[repr(C)] #[derive(Clone, Copy)] struct Size(Pair);
    #[repr(C)] #[derive(Clone, Copy)] struct Rect(Point, Size);
    unsafe impl Encode for Point { const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]); }
    unsafe impl Encode for Size { const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]); }
    unsafe impl Encode for Rect { const ENCODING: Encoding = Encoding::Struct("CGRect", &[Point::ENCODING, Size::ENCODING]); }
    let ns = w.ns_window().ok()? as *mut AnyObject;
    unsafe {
        // Cocoa counts from the bottom of the first screen.
        let screens: *mut AnyObject = msg_send![class!(NSScreen), screens];
        let first: *mut AnyObject = msg_send![screens, firstObject];
        let mut screen: *mut AnyObject = msg_send![ns, screen];
        if screen.is_null() { screen = first; }
        if ns.is_null() || screen.is_null() { return None; }
        let full: Rect = msg_send![first, frame];
        let height = full.1.0.1;
        let flip = |r: Rect| [r.0.0.0, height - r.0.0.1 - r.1.0.1, r.1.0.0, r.1.0.1];
        let (now, visible): (Rect, Rect) = (msg_send![ns, frame], msg_send![screen, visibleFrame]);
        let s = flip(visible);
        let from = if corner { [s[0] + s[2] - size.0, s[1] + s[3] - size.1, size.0, size.1] } else { flip(now) };
        let (f, anchor) = resized(from, s, size.0, size.1);
        if look { return Some(anchor); }
        let to = Rect(Point(Pair(f[0], height - f[1] - f[3])), Size(Pair(f[2], f[3])));
        // The page never changes size. It stays pinned to the corner the window grows out of, and the window
        // only shows more or less of it. If the page were resized too, it would be drawn a frame late and
        // everything in it would jump.
        let content: *mut AnyObject = msg_send![ns, contentView];
        let page = page_view(content);
        if !page.is_null() {
            // Which margins give way (AppKit counts from the bottom): left 1, right 4, below 8, above 32.
            let mask: usize = (if anchor.right { 1 } else { 4 }) | (if anchor.up { 32 } else { 8 });
            let pinned: usize = msg_send![page, autoresizingMask];
            let _: () = msg_send![page, setAutoresizingMask: mask];
            let _: () = msg_send![ns, setFrame: to, display: pinned == mask];
            if pinned != mask {
                let at = Point(Pair(if anchor.right { f[2] - PAGE.0 } else { 0.0 }, if anchor.up { 0.0 } else { f[3] - PAGE.1 }));
                let _: () = msg_send![page, setFrame: Rect(at, Size(Pair(PAGE.0, PAGE.1)))];
            }
            return Some(anchor);
        }
        let _: () = msg_send![ns, setFrame: to, display: true];
        Some(anchor)
    }
}
#[cfg(not(target_os = "macos"))]
fn place(w: &tauri::WebviewWindow, size: (f64, f64), corner: bool, look: bool) -> Option<Anchor> {
    let m = w.current_monitor().ok()??;
    let sf = m.scale_factor();
    let (p, z) = (m.position().to_logical::<f64>(sf), m.size().to_logical::<f64>(sf));
    let s = [p.x, p.y, z.width, z.height - 48.0]; // room for a taskbar
    let (at, is) = (w.outer_position().ok()?.to_logical::<f64>(sf), w.outer_size().ok()?.to_logical::<f64>(sf));
    let from = if corner { [s[0] + s[2] - size.0, s[1] + s[3] - size.1, size.0, size.1] } else { [at.x, at.y, is.width, is.height] };
    let (f, anchor) = resized(from, s, size.0, size.1);
    if look { return Some(anchor); }
    w.set_size(LogicalSize::new(f[2], f[3])).ok()?;
    w.set_position(tauri::LogicalPosition::new(f[0], f[1])).ok()?;
    Some(anchor)
}

struct Engine {
    port: u16,
    token: String,
    child: Mutex<Option<Child>>,
    started: Instant,
}

#[derive(serde::Serialize)]
struct EngineInfo { port: u16, token: String, ready: bool, error: Option<String> }

#[tauri::command]
fn engine_info(state: tauri::State<Engine>) -> EngineInfo {
    let mut error = None;
    if let Some(child) = state.child.lock().unwrap().as_mut() {
        if let Ok(Some(code)) = child.try_wait() { error = Some(format!("engine exited ({code})")); }
    } else {
        error = Some("engine not started (is Node.js 22.6+ installed?)".into());
    }
    let ready = error.is_none() && std::net::TcpStream::connect_timeout(
        &format!("127.0.0.1:{}", state.port).parse().unwrap(), Duration::from_millis(100)).is_ok();
    let _ = state.started;
    EngineInfo { port: state.port, token: state.token.clone(), ready, error }
}

fn token() -> String {
    let mut buf = [0u8; 24];
    if std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf)).is_err() {
        // Windows fallback: hash of time, pid and address entropy.
        let seed = format!("{:?}{}{:p}", Instant::now(), std::process::id(), &buf);
        for (i, b) in seed.bytes().enumerate() { buf[i % 24] ^= b.rotate_left((i % 7) as u32); }
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map(|a| a.port()).unwrap_or(47615)
}

fn engine_dir() -> PathBuf {
    if let Ok(d) = std::env::var("OV_ENGINE_DIR") { return PathBuf::from(d); }
    PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../engine"))
}

fn node_bin() -> String {
    if let Ok(n) = std::env::var("OV_NODE") { return n; }
    for c in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
        if std::path::Path::new(c).exists() { return c.into(); }
    }
    "node".into()
}

fn spawn_engine(port: u16, token: &str) -> Option<Child> {
    let dir = engine_dir();
    Command::new(node_bin())
        .arg(dir.join("src/server.ts"))
        .current_dir(&dir)
        .env("OV_PORT", port.to_string())
        .env("OV_TOKEN", token)
        .env("OV_EXIT_ON_STDIN_CLOSE", "1")
        .env("OV_APP_PID", std::process::id().to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| eprintln!("openvelocity: failed to start engine: {e}"))
        .ok()
}

/// Overlay: click-through by default; interactive only while the user is drawing.
#[tauri::command]
fn set_overlay_interactive(app: tauri::AppHandle, on: bool) -> Result<(), String> {
    let w = app.get_webview_window("overlay").ok_or("no overlay")?;
    w.set_ignore_cursor_events(!on).map_err(|e| e.to_string())?;
    if on { let _ = w.set_focus(); }
    Ok(())
}

/// The bar grows into the panel and shrinks back. Says where the window is anchored, so the UI can put
/// the bar at that end. look: only say it, change nothing.
#[tauri::command]
fn fit_pill(app: tauri::AppHandle, w: f64, h: f64, look: Option<bool>) -> Result<Anchor, String> {
    let pill = app.get_webview_window("pill").ok_or("no pill")?;
    place(&pill, (w, h.max(56.0)), false, look.unwrap_or(false)).ok_or("cannot place the window".into())
}

/// The agent is about to use the mouse in this area (x1, y1, x2, y2 in screen points). If our window is
/// there, let the click through to the app below. Without an area, the window takes clicks again.
#[tauri::command]
fn make_way(app: tauri::AppHandle, area: Option<[f64; 4]>) -> Result<bool, String> {
    let mut any = false;
    for w in ["pill", "pip"].into_iter().filter_map(|name| app.get_webview_window(name)) {
        let covered = match area {
            None => false,
            Some([x1, y1, x2, y2]) => {
                let sf = w.scale_factor().map_err(|e| e.to_string())?;
                let at = w.outer_position().map_err(|e| e.to_string())?.to_logical::<f64>(sf);
                let size = w.outer_size().map_err(|e| e.to_string())?.to_logical::<f64>(sf);
                x2 >= at.x && x1 <= at.x + size.width && y2 >= at.y && y1 <= at.y + size.height
            }
        };
        w.set_ignore_cursor_events(covered).map_err(|e| e.to_string())?;
        any |= covered;
    }
    Ok(any)
}

/// Where the picture-in-picture window was left, and how wide: it comes back there while the app runs.
static PIP_AT: Mutex<Option<(f64, f64, f64)>> = Mutex::new(None);

/// Picture in picture: a small window of its own, made when it is needed and closed afterwards. It never
/// takes the keyboard by opening.
#[tauri::command]
async fn show_pip(app: tauri::AppHandle, on: bool) -> Result<(), String> {
    let open = app.get_webview_window("pip");
    if on == open.is_some() { return Ok(()); }
    if let Some(w) = open {
        if let (Ok(sf), Ok(at), Ok(size)) = (w.scale_factor(), w.outer_position(), w.outer_size()) {
            let (at, size) = (at.to_logical::<f64>(sf), size.to_logical::<f64>(sf));
            *PIP_AT.lock().unwrap() = Some((at.x, at.y, size.width));
        }
        return w.destroy().map_err(|e| e.to_string());
    }
    let screen = app.primary_monitor().ok().flatten().map(|m| m.size().to_logical::<f64>(m.scale_factor()).width).unwrap_or(1440.0);
    let (x, y, width) = PIP_AT.lock().unwrap().unwrap_or((screen - 376.0, 48.0, 360.0));
    let w = WebviewWindowBuilder::new(&app, "pip", WebviewUrl::App("index.html#pip".into()))
        .title("OpenVelocity picture in picture")
        .transparent(true).decorations(false).shadow(false).always_on_top(true).skip_taskbar(true)
        .resizable(true).min_inner_size(220.0, 120.0).focused(false).visible_on_all_workspaces(true)
        .position(x, y).inner_size(width, width * 0.65 + 34.0) // nothing shows until the page fades in
        .build().map_err(|e| e.to_string())?;
    let front = w.clone();
    w.run_on_main_thread(move || harden_window(&front, 101)).map_err(|e| e.to_string())
}

/// Give the picture the shape of the window it shows.
#[tauri::command]
fn fit_pip(app: tauri::AppHandle, w: f64, h: f64) -> Result<(), String> {
    let pip = app.get_webview_window("pip").ok_or("no picture")?;
    let sf = pip.scale_factor().map_err(|e| e.to_string())?;
    let now = pip.inner_size().map_err(|e| e.to_string())?.to_logical::<f64>(sf);
    if (now.width - w).abs() < 1.0 && (now.height - h).abs() < 2.0 { return Ok(()); }
    pip.set_size(tauri::LogicalSize::new(w, h.max(120.0))).map_err(|e| e.to_string())
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) { app.exit(0); }

/// Like Freefall's overlay panels: present on every desktop and over full-screen apps, and (for
/// the overlay) above everything else. Optionally hidden from screen capture.
#[cfg(target_os = "macos")]
fn harden_window(w: &tauri::WebviewWindow, level: isize) {
    use objc2::{msg_send, runtime::AnyObject};
    let Ok(ptr) = w.ns_window() else { return };
    let ns = ptr as *mut AnyObject;
    if ns.is_null() { return; }
    // canJoinAllSpaces | stationary | ignoresCycle | fullScreenAuxiliary
    let behavior: usize = (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8);
    unsafe {
        // Hidden from screen capture only when asked (OV_HIDE_FROM_CAPTURE=1): otherwise your own
        // screenshots and recordings could not show the panel either.
        if std::env::var("OV_HIDE_FROM_CAPTURE").as_deref() == Ok("1") {
            let _: () = msg_send![ns, setSharingType: 0usize]; // NSWindowSharingNone
        }
        let _: () = msg_send![ns, setCollectionBehavior: behavior];
        let _: () = msg_send![ns, setLevel: level];
    }
}
#[cfg(not(target_os = "macos"))]
fn harden_window(_w: &tauri::WebviewWindow, _level: isize) {}

/// WebKit ignores the mouse while another app is in front, which is most of the time here. Watch it over the
/// bar ourselves and tell the UI where it is, so hints show up then too.
#[cfg(target_os = "macos")]
fn watch_pointer(w: &tauri::WebviewWindow) {
    use objc2::{class, msg_send, runtime::{AnyObject, ClassBuilder, Sel}, sel, Encode, Encoding};
    use std::sync::OnceLock;
    #[repr(C)] #[derive(Clone, Copy)] struct Point(f64, f64);
    #[repr(C)] #[derive(Clone, Copy)] struct Size(f64, f64);
    #[repr(C)] #[derive(Clone, Copy)] struct Rect(Point, Size);
    unsafe impl Encode for Point { const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]); }
    unsafe impl Encode for Size { const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]); }
    unsafe impl Encode for Rect { const ENCODING: Encoding = Encoding::Struct("CGRect", &[Point::ENCODING, Size::ENCODING]); }
    static WINDOW: OnceLock<tauri::WebviewWindow> = OnceLock::new();
    static SENT: Mutex<Option<Instant>> = Mutex::new(None);
    extern "C" fn moved(_: &AnyObject, _: Sel, event: *mut AnyObject) {
        let Ok(mut sent) = SENT.lock() else { return };
        if sent.is_some_and(|t| t.elapsed() < Duration::from_millis(25)) { return; }
        *sent = Some(Instant::now());
        let Some(w) = WINDOW.get() else { return };
        if w.is_focused().unwrap_or(true) || event.is_null() { return; } // the page sees the mouse by itself
        // Where that is on the page, which is larger than the window. Web views count from the top left.
        let Ok(ns) = w.ns_window() else { return };
        let at: Point = unsafe {
            let page = page_view(msg_send![ns as *mut AnyObject, contentView]);
            if page.is_null() { return; }
            let inside: Point = msg_send![event, locationInWindow];
            let none: *mut AnyObject = std::ptr::null_mut();
            msg_send![page, convertPoint: inside, fromView: none]
        };
        let _ = w.emit("ov://pointer", [at.0, at.1]);
    }
    extern "C" fn left(_: &AnyObject, _: Sel, _: *mut AnyObject) {
        if let Some(w) = WINDOW.get() { let _ = w.emit("ov://pointer", ()); }
    }
    let Ok(ns) = w.ns_window() else { return };
    let ns = ns as *mut AnyObject;
    if ns.is_null() || WINDOW.set(w.clone()).is_err() { return; }
    let Some(mut class) = ClassBuilder::new(c"OVPointerWatch", class!(NSObject)) else { return };
    unsafe {
        class.add_method(sel!(mouseMoved:), moved as extern "C" fn(_, _, _));
        class.add_method(sel!(mouseEntered:), moved as extern "C" fn(_, _, _));
        class.add_method(sel!(mouseExited:), left as extern "C" fn(_, _, _));
        let owner: *mut AnyObject = msg_send![class.register(), new]; // lives as long as the window
        let view: *mut AnyObject = msg_send![ns, contentView];
        let none: *mut AnyObject = std::ptr::null_mut();
        let area: *mut AnyObject = msg_send![class!(NSTrackingArea), alloc];
        // mouseEnteredAndExited | mouseMoved | activeAlways | inVisibleRect
        let area: *mut AnyObject = msg_send![area, initWithRect: Rect(Point(0.0, 0.0), Size(0.0, 0.0)), options: 0x283usize, owner: owner, userInfo: none];
        let _: () = msg_send![view, addTrackingArea: area];
    }
}
#[cfg(not(target_os = "macos"))]
fn watch_pointer(_w: &tauri::WebviewWindow) {}

fn build_overlay_windows(app: &tauri::App) -> tauri::Result<()> {
    let (mw, mh, sf) = app.primary_monitor()?.map(|m| (m.size().width as f64, m.size().height as f64, m.scale_factor())).unwrap_or((1440.0, 900.0, 1.0));
    let (lw, lh) = (mw / sf, mh / sf);
    let overlay = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("index.html#overlay".into()))
        .title("OpenVelocity overlay")
        .transparent(true).decorations(false).shadow(false).always_on_top(true).skip_taskbar(true)
        .resizable(false).focused(false).visible_on_all_workspaces(true)
        .position(0.0, 0.0).inner_size(lw, lh)
        .build()?;
    overlay.set_ignore_cursor_events(true)?;
    harden_window(&overlay, 1000); // NSScreenSaverWindowLevel: cursors and edge glow above everything
    let pill = WebviewWindowBuilder::new(app, "pill", WebviewUrl::App("index.html#pill".into()))
        .title("OpenVelocity")
        .transparent(true).decorations(false).shadow(false).always_on_top(true).skip_taskbar(true)
        .resizable(false).visible_on_all_workspaces(true)
        .position(lw - BAR.0, lh - BAR.1 - 80.0).inner_size(BAR.0, BAR.1)
        .build()?;
    harden_window(&pill, 101);     // above normal floating windows (NSPopUpMenuWindowLevel)
    watch_pointer(&pill);
    let _ = place(&pill, BAR, true, false); // bottom right, where it covers the least
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let port = free_port();
    let tok = token();
    let child = spawn_engine(port, &tok);
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, sc, ev| {
                    if ev.state() != ShortcutState::Pressed { return; }
                    let Some((_, _, event)) = SHORTCUTS.iter().find(|(mods, key, _)| sc.matches(*mods, *key)) else { return };
                    // The panel takes the keyboard. Drawing has its own window, and the mic needs none.
                    if !matches!(*event, "ov://draw" | "ov://mic") {
                        if let Some(p) = app.get_webview_window("pill") { let _ = p.set_focus(); }
                    }
                    let _ = app.emit(event, ());
                })
                .build(),
        )
        .setup(|app| {
            build_overlay_windows(app)?;
            let gs = app.global_shortcut();
            for (mods, key, _) in SHORTCUTS {
                if let Err(e) = gs.register(Shortcut::new(Some(mods), key)) { eprintln!("openvelocity: shortcut unavailable: {e}"); }
            }
            Ok(())
        })
        .manage(Engine { port, token: tok, child: Mutex::new(child), started: Instant::now() })
        .invoke_handler(tauri::generate_handler![engine_info, set_overlay_interactive, fit_pill, make_way, show_pip, fit_pip, quit_app])
        .build(tauri::generate_context!())
        .expect("error while building OpenVelocity")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(mut c) = app.state::<Engine>().child.lock().unwrap().take() {
                    drop(c.stdin.take()); // engine exits when stdin closes
                    std::thread::sleep(Duration::from_millis(300));
                    let _ = c.kill();
                }
            }
        });
}
