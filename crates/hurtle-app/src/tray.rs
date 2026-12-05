//! System tray icon (StatusNotifierItem): shows that Hurtle is running and
//! what it's doing, and keeps it reachable after the window is closed.
//!
//! The tray lives on the engine's tokio runtime. It talks to the GPUI side
//! through atomic flags the app polls (`show`, `quit`, and whether a tray host
//! is attached or still being waited on at login).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use hurtle_core::{Engine, Status, util};
use ksni::TrayMethods as _;
use ksni::menu::StandardItem;

pub struct Flags {
    pub show: AtomicBool,
    pub quit: AtomicBool,
    /// True while the tray icon is registered with a StatusNotifierWatcher.
    pub tray: AtomicBool,
    /// True while startup is still waiting for a StatusNotifierWatcher to appear.
    pub tray_pending: AtomicBool,
}

struct HurtleTray {
    engine: Arc<Engine>,
    flags: Arc<Flags>,
    active: usize,
    queued: usize,
    speed: f64,
    icon: Vec<ksni::Icon>,
}

impl HurtleTray {
    fn summary(&self) -> String {
        match (self.active, self.queued) {
            (0, 0) => "Idle".into(),
            (0, q) => format!("{q} waiting"),
            (a, 0) => format!("{a} downloading · {}", util::fmt_speed(self.speed)),
            (a, q) => format!(
                "{a} downloading · {} · {q} waiting",
                util::fmt_speed(self.speed)
            ),
        }
    }
}

impl ksni::Tray for HurtleTray {
    fn id(&self) -> String {
        "hurtle".into()
    }
    fn title(&self) -> String {
        format!("Hurtle: {}", self.summary())
    }
    fn category(&self) -> ksni::Category {
        ksni::Category::ApplicationStatus
    }
    fn icon_name(&self) -> String {
        "hurtle".into()
    }
    fn icon_pixmap(&self) -> Vec<ksni::Icon> {
        self.icon.clone()
    }
    fn tool_tip(&self) -> ksni::ToolTip {
        ksni::ToolTip {
            title: "Hurtle".into(),
            description: self.summary(),
            ..Default::default()
        }
    }
    fn activate(&mut self, _x: i32, _y: i32) {
        self.flags.show.store(true, Ordering::Relaxed);
    }
    fn watcher_online(&self) {
        self.flags.tray.store(true, Ordering::Release);
    }
    fn watcher_offline(&self, _reason: ksni::OfflineReason) -> bool {
        self.flags.tray.store(false, Ordering::Release);
        true
    }
    fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
        let busy = self.active + self.queued > 0;
        vec![
            StandardItem {
                label: self.summary(),
                enabled: false,
                ..Default::default()
            }
            .into(),
            ksni::MenuItem::Separator,
            StandardItem {
                label: "Show Hurtle".into(),
                icon_name: "window-new".into(),
                activate: Box::new(|t: &mut Self| t.flags.show.store(true, Ordering::Relaxed)),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: "Pause all".into(),
                icon_name: "media-playback-pause".into(),
                enabled: busy,
                activate: Box::new(|t: &mut Self| t.engine.pause_all()),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: "Resume all".into(),
                icon_name: "media-playback-start".into(),
                activate: Box::new(|t: &mut Self| t.engine.resume_all()),
                ..Default::default()
            }
            .into(),
            ksni::MenuItem::Separator,
            StandardItem {
                label: "Quit".into(),
                icon_name: "application-exit".into(),
                activate: Box::new(|t: &mut Self| t.flags.quit.store(true, Ordering::Relaxed)),
                ..Default::default()
            }
            .into(),
        ]
    }
}

/// The app icon as ARGB32 pixmaps, so the tray works without an installed
/// icon theme entry (e.g. `mise run dev`).
fn pixmaps() -> Vec<ksni::Icon> {
    [
        &include_bytes!("../../../extension/src/icons/icon-32.png")[..],
        &include_bytes!("../../../extension/src/icons/icon-48.png")[..],
        &include_bytes!("../../../extension/src/icons/icon-128.png")[..],
    ]
    .into_iter()
    .filter_map(|bytes| {
        let mut dec = png::Decoder::new(std::io::Cursor::new(bytes));
        dec.set_transformations(png::Transformations::EXPAND | png::Transformations::ALPHA);
        let mut reader = dec.read_info().ok()?;
        let mut buf = vec![0; reader.output_buffer_size()?];
        let info = reader.next_frame(&mut buf).ok()?;
        if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
            return None;
        }
        let data = buf[..info.buffer_size()]
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|&[r, g, b, a]| [a, r, g, b])
            .collect();
        Some(ksni::Icon {
            width: info.width as i32,
            height: info.height as i32,
            data,
        })
    })
    .collect()
}

/// How long to wait for `org.kde.StatusNotifierWatcher` to appear at session
/// startup (e.g. while a Wayland shell/bar is still launching alongside XDG
/// autostart entries).
const WATCHER_WAIT: Duration = Duration::from_secs(15);
const WATCHER_POLL: Duration = Duration::from_millis(250);

fn build_tray(engine: &Arc<Engine>, flags: &Arc<Flags>, icon: Vec<ksni::Icon>) -> HurtleTray {
    HurtleTray {
        engine: engine.clone(),
        flags: flags.clone(),
        active: 0,
        queued: 0,
        speed: 0.0,
        icon,
    }
}

fn spawn_updater(engine: &Arc<Engine>, handle: ksni::Handle<HurtleTray>) {
    // Keep the tooltip/menu summary current.
    let rt = engine.runtime().clone();
    let engine = Arc::downgrade(engine);
    rt.spawn(async move {
        let mut last = (usize::MAX, usize::MAX, u64::MAX);
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let Some(engine) = engine.upgrade() else {
                break;
            };
            let list = engine.snapshot();
            let active = list.iter().filter(|d| d.status.is_active()).count();
            let queued = list.iter().filter(|d| d.status == Status::Queued).count();
            let speed: f64 = list.iter().map(|d| d.speed).sum();
            // Round so the tray isn't re-sent for every byte/s of jitter.
            let key = (active, queued, (speed / 10_240.0) as u64);
            if key != last {
                last = key;
                if handle
                    .update(|t| {
                        t.active = active;
                        t.queued = queued;
                        t.speed = speed;
                    })
                    .await
                    .is_none()
                {
                    break;
                }
            }
        }
    });
}

/// Register the tray icon.
///
/// Updates `flags.tray` once registered. If the session bus is up but no
/// `StatusNotifierWatcher` / tray host is ready yet (common at login while the
/// desktop bar is still starting), sets `flags.tray_pending` and retries in the
/// background until `WATCHER_WAIT` elapses.
pub fn start(engine: &Arc<Engine>, flags: Arc<Flags>) {
    let icon = pixmaps();
    let rt = engine.runtime().clone();
    match rt.block_on(build_tray(engine, &flags, icon.clone()).spawn()) {
        Ok(handle) => {
            flags.tray.store(true, Ordering::Release);
            spawn_updater(engine, handle);
        }
        Err(ksni::Error::Dbus(e)) => {
            eprintln!("hurtle: no tray icon: {e}");
        }
        Err(first_err) => {
            flags.tray_pending.store(true, Ordering::Release);
            let engine = Arc::downgrade(engine);
            rt.spawn(async move {
                let deadline = tokio::time::Instant::now() + WATCHER_WAIT;
                let mut last_err = first_err;
                loop {
                    tokio::time::sleep(WATCHER_POLL).await;
                    let Some(eng) = engine.upgrade() else {
                        break;
                    };
                    match build_tray(&eng, &flags, icon.clone()).spawn().await {
                        Ok(handle) => {
                            // Publish `tray = true` before clearing `tray_pending` so
                            // readers that check `tray_pending` then `tray` never see
                            // both false on success.
                            flags.tray.store(true, Ordering::Release);
                            flags.tray_pending.store(false, Ordering::Release);
                            spawn_updater(&eng, handle);
                            return;
                        }
                        Err(ksni::Error::Dbus(e)) => {
                            last_err = ksni::Error::Dbus(e);
                            break;
                        }
                        Err(e) => {
                            last_err = e;
                        }
                    }
                    if tokio::time::Instant::now() >= deadline {
                        break;
                    }
                }
                eprintln!("hurtle: no tray icon: {last_err}");
                flags.tray_pending.store(false, Ordering::Release);
            });
        }
    }
}
