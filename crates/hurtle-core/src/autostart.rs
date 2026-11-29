//! Start Hurtle when the user signs in, as a tray icon without a window.
//!
//! The OS keeps the setting, so it is never out of sync with what will run:
//! - Linux & BSD: an XDG autostart entry, `$XDG_CONFIG_HOME/autostart/hurtle.desktop`.
//! - Windows: the `Hurtle` value under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`.
//! - macOS: a LaunchAgent, `~/Library/LaunchAgents/io.github.arafays.hurtle.plist`.
//!
//! Each starts this executable with [`BACKGROUND_ARG`]. A second launch only
//! hands over to the running instance, so it's harmless when Hurtle is already up.

/// The argument autostart passes: start without opening the window.
pub const BACKGROUND_ARG: &str = "--background";

/// Whether Hurtle starts at sign-in.
pub fn is_enabled() -> bool {
    imp::is_enabled()
}

/// Turn starting at sign-in on or off, for the executable that is running now.
pub fn set(on: bool) -> Result<(), String> {
    let r = imp::set(on);
    if let Err(e) = &r {
        crate::log::log("app", format!("start at sign-in: {e}"));
    }
    r
}

/// App start: when autostart is on but points at a program that has moved
/// (a reinstall elsewhere), point it at this one. Release builds only, so a
/// dev build never takes it over.
pub fn refresh() {
    if cfg!(debug_assertions) || !is_enabled() {
        return;
    }
    if imp::points_elsewhere() {
        let _ = set(true);
    }
}

fn exe() -> Result<std::path::PathBuf, String> {
    std::env::current_exe().map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- Linux & BSD

#[cfg(not(any(windows, target_os = "macos")))]
mod imp {
    use std::path::{Path, PathBuf};

    fn entry_path() -> Option<PathBuf> {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| dirs::home_dir().map(|h| h.join(".config")))
            .map(|c| c.join("autostart").join("hurtle.desktop"))
    }

    /// Quote an Exec argument when it needs it (desktop entry spec).
    fn quote(s: &str) -> String {
        if s.chars().any(|c| " \t\"'\\$\x60<>~|&;*?#()".contains(c)) {
            let inner = s
                .replace('\\', "\\\\\\\\")
                .replace('"', "\\\\\"")
                .replace('\x60', "\\\\\x60")
                .replace('$', "\\\\$");
            format!("\"{inner}\"")
        } else {
            s.to_string()
        }
    }

    pub(super) fn entry_text(exe: &Path) -> String {
        format!(
            "[Desktop Entry]\nType=Application\nName=Hurtle\n\
             Comment=Download accelerator, in the tray\nExec={} {}\nIcon=hurtle\n\
             Terminal=false\nX-GNOME-Autostart-enabled=true\n",
            quote(&exe.to_string_lossy()),
            super::BACKGROUND_ARG
        )
    }

    /// An entry turned off by the desktop's own settings app counts as off.
    pub(super) fn entry_enabled(text: &str) -> bool {
        !text.lines().any(|l| {
            let l = l.trim();
            l.eq_ignore_ascii_case("Hidden=true")
                || l.eq_ignore_ascii_case("X-GNOME-Autostart-enabled=false")
        })
    }

    pub(super) fn is_enabled() -> bool {
        entry_path()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .is_some_and(|t| entry_enabled(&t))
    }

    pub(super) fn points_elsewhere() -> bool {
        let (Some(p), Ok(exe)) = (entry_path(), super::exe()) else {
            return false;
        };
        std::fs::read_to_string(p).is_ok_and(|t| t != entry_text(&exe))
    }

    pub(super) fn set(on: bool) -> Result<(), String> {
        let path = entry_path().ok_or("no home folder")?;
        if !on {
            return match std::fs::remove_file(&path) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    Err(format!("removing {}: {e}", path.display()))
                }
                _ => Ok(()),
            };
        }
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, entry_text(&super::exe()?))
            .map_err(|e| format!("writing {}: {e}", path.display()))
    }
}

// -------------------------------------------------------------------- Windows

#[cfg(windows)]
mod imp {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const RUN: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    const NAME: &str = "Hurtle";

    fn reg(args: &[&str]) -> Option<String> {
        let out = Command::new("reg")
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .output()
            .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    }

    fn command() -> Result<String, String> {
        let p = super::exe()?;
        let s = p.to_string_lossy();
        let s = s.strip_prefix(r"\\?\").unwrap_or(&s);
        Ok(format!("\"{s}\" {}", super::BACKGROUND_ARG))
    }

    fn current() -> Option<String> {
        reg(&["query", RUN, "/v", NAME])?
            .lines()
            .find_map(|l| l.split_once("REG_SZ").map(|(_, v)| v.trim().to_string()))
    }

    pub(super) fn is_enabled() -> bool {
        current().is_some()
    }

    pub(super) fn points_elsewhere() -> bool {
        current().is_some_and(|c| command().is_ok_and(|want| c != want))
    }

    pub(super) fn set(on: bool) -> Result<(), String> {
        if on {
            let cmd = command()?;
            reg(&["add", RUN, "/v", NAME, "/t", "REG_SZ", "/d", &cmd, "/f"])
                .map(|_| ())
                .ok_or_else(|| "couldn't write the Run key".into())
        } else if is_enabled() {
            reg(&["delete", RUN, "/v", NAME, "/f"])
                .map(|_| ())
                .ok_or_else(|| "couldn't remove the Run key".into())
        } else {
            Ok(())
        }
    }
}

// ---------------------------------------------------------------------- macOS

#[cfg(target_os = "macos")]
mod imp {
    use std::path::PathBuf;

    const LABEL: &str = "io.github.arafays.hurtle";

    fn plist_path() -> Option<PathBuf> {
        dirs::home_dir().map(|h| {
            h.join("Library/LaunchAgents")
                .join(format!("{LABEL}.plist"))
        })
    }

    fn xml_escape(s: &str) -> String {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    }

    fn plist_text() -> Result<String, String> {
        let exe = super::exe()?;
        Ok(format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
             <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
             <plist version=\"1.0\">\n<dict>\n\
             \t<key>Label</key><string>{LABEL}</string>\n\
             \t<key>ProgramArguments</key>\n\t<array>\n\
             \t\t<string>{}</string>\n\t\t<string>{}</string>\n\t</array>\n\
             \t<key>RunAtLoad</key><true/>\n\
             \t<key>ProcessType</key><string>Interactive</string>\n\
             </dict>\n</plist>\n",
            xml_escape(&exe.to_string_lossy()),
            super::BACKGROUND_ARG
        ))
    }

    pub(super) fn is_enabled() -> bool {
        plist_path().is_some_and(|p| p.is_file())
    }

    pub(super) fn points_elsewhere() -> bool {
        let (Some(p), Ok(want)) = (plist_path(), plist_text()) else {
            return false;
        };
        std::fs::read_to_string(p).is_ok_and(|t| t != want)
    }

    pub(super) fn set(on: bool) -> Result<(), String> {
        let path = plist_path().ok_or("no home folder")?;
        if !on {
            return match std::fs::remove_file(&path) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    Err(format!("removing {}: {e}", path.display()))
                }
                _ => Ok(()),
            };
        }
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, plist_text()?).map_err(|e| format!("writing {}: {e}", path.display()))
    }
}

#[cfg(all(test, not(any(windows, target_os = "macos"))))]
mod tests {
    use super::imp::*;
    use std::path::Path;

    #[test]
    fn entry_starts_in_background() {
        let e = entry_text(Path::new("/opt/My Apps/hurtle"));
        assert!(e.contains("Exec=\"/opt/My Apps/hurtle\" --background\n"));
        assert!(entry_enabled(&e));
        assert!(!entry_enabled(&format!("{e}Hidden=true\n")));
        assert!(!entry_enabled(
            "[Desktop Entry]\nX-GNOME-Autostart-enabled=false\n"
        ));
    }
}
