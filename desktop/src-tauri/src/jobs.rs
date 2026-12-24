//! The two long commands, `review --plan` and `usage --refresh`, run as jobs:
//! `start_job` answers with an id at once, then `job-progress` and one
//! `job-done` follow.

use std::collections::HashMap;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::suit::{classify, resolve, run_job, signal_group, Control, SuitError, GRACE};

const PROGRESS: &str = "job-progress";
const DONE: &str = "job-done";

type Running = Arc<Mutex<HashMap<u32, Arc<Control>>>>;

/// The jobs that have not ended.
#[derive(Default)]
pub struct Jobs {
    last: AtomicU32,
    running: Running,
}

fn lock(running: &Running) -> MutexGuard<'_, HashMap<u32, Arc<Control>>> {
    running.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Jobs {
    /// Starts `args` on a thread of its own and returns its id.
    fn start<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        args: Vec<String>,
        limit: Option<Duration>,
        bin: impl FnOnce() -> Result<PathBuf, SuitError> + Send + 'static,
    ) -> Result<u32, SuitError> {
        let shape = classify(&args)?;
        if !shape.job {
            return Err(SuitError::NotAllowed(format!(
                "'suit {}' as a job",
                args.join(" ")
            )));
        }
        let limit = limit.or(shape.limit);
        let id = self.last.fetch_add(1, Ordering::SeqCst) + 1;
        let control = Arc::new(Control::default());
        lock(&self.running).insert(id, control.clone());
        let (app, running) = (app.clone(), self.running.clone());
        std::thread::spawn(move || {
            let result = bin().and_then(|bin| {
                run_job(&bin, &args, limit, &control, &mut |read, total| {
                    // No window to tell is no reason to stop the work.
                    let _ = app.emit(PROGRESS, json!({"id": id, "read": read, "total": total}));
                })
            });
            lock(&running).remove(&id);
            let done: Value = match result {
                Ok(value) => json!({"id": id, "value": value}),
                Err(e) => json!({"id": id, "error": e.to_string()}),
            };
            let _ = app.emit(DONE, done);
        });
        Ok(id)
    }

    /// Asks a job to stop. It still ends with its `job-done`.
    pub fn cancel(&self, id: u32) {
        if let Some(control) = lock(&self.running).get(&id) {
            control.state().cancelled = true;
        }
    }

    /// Cancels every job without waiting for any: the app is about to exit.
    pub fn quit(&self) {
        for control in lock(&self.running).values() {
            let mut state = control.state();
            state.cancelled = true;
            if let Some(pgid) = state.pgid {
                stop_and_leave(pgid);
            }
        }
    }
}

/// SIGTERM now, and SIGKILL after [`GRACE`] from a process that outlives us.
fn stop_and_leave(pgid: u32) {
    signal_group(pgid, "TERM");
    // The only words the shell is given are these numbers.
    let script = format!("sleep {}; kill -s KILL -- -{pgid}", GRACE.as_secs());
    let _ = Command::new("/bin/sh")
        .args(["-c", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn();
}

#[tauri::command]
pub async fn start_job(app: tauri::AppHandle, args: Vec<String>) -> Result<u32, String> {
    let config_dir = app.path().app_config_dir().ok();
    app.state::<Jobs>()
        .start(&app, args, None, move || resolve(config_dir.as_deref()))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cancel_job(jobs: tauri::State<'_, Jobs>, id: u32) {
    jobs.cancel(id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;
    use std::process::Command;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    use tauri::test::{mock_app, MockRuntime};
    use tauri::Listener;

    /// A symlink to the fake in a directory of its own, so it can log there.
    struct Fake(PathBuf);

    impl Fake {
        fn new(name: &str) -> Fake {
            let dir = std::env::temp_dir().join(format!("suit-job-{}-{name}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            let target = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-suit.sh");
            std::os::unix::fs::symlink(target, dir.join("suit")).unwrap();
            Fake(dir)
        }

        fn bin(&self) -> PathBuf {
            self.0.join("suit")
        }

        /// The grandchild of a hanging job, once it has started.
        fn grandchild(&self) -> String {
            let file = self.bin().with_extension("pid");
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let pid = fs::read_to_string(&file).unwrap_or_default();
                if pid.ends_with('\n') {
                    return pid.trim().to_string();
                }
                assert!(Instant::now() < deadline, "no grandchild");
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }

    impl Drop for Fake {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn alive(pid: &str) -> bool {
        Command::new("/bin/kill")
            .args(["-0", pid])
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success()
    }

    /// Whether the process is gone within `within`.
    fn gone(pid: &str, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        while alive(pid) {
            if Instant::now() > deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        true
    }

    struct Harness {
        app: tauri::App<MockRuntime>,
        jobs: Jobs,
        events: mpsc::Receiver<(&'static str, Value)>,
    }

    impl Harness {
        fn new() -> Harness {
            let app = mock_app();
            let (send, events) = mpsc::channel();
            for name in [PROGRESS, DONE] {
                let send = send.clone();
                app.listen_any(name, move |event| {
                    let payload = serde_json::from_str(event.payload()).unwrap();
                    let _ = send.send((name, payload));
                });
            }
            Harness {
                app,
                jobs: Jobs::default(),
                events,
            }
        }

        fn start(&self, fake: &Fake, args: &[&str]) -> Result<u32, SuitError> {
            self.start_within(fake, args, None)
        }

        fn start_within(
            &self,
            fake: &Fake,
            args: &[&str],
            limit: Option<Duration>,
        ) -> Result<u32, SuitError> {
            let args = args.iter().map(|a| a.to_string()).collect();
            let bin = fake.bin();
            self.jobs
                .start(self.app.handle(), args, limit, move || Ok(bin))
        }

        fn next(&self) -> (&'static str, Value) {
            self.events.recv_timeout(Duration::from_secs(20)).unwrap()
        }
    }

    #[test]
    fn progress_comes_before_the_value() {
        let (h, fake) = (Harness::new(), Fake::new("progress"));
        let id = h.start(&fake, &["usage", "--refresh"]).unwrap();
        for read in [1, 3] {
            assert_eq!(
                h.next(),
                (PROGRESS, json!({"id": id, "read": read, "total": 3}))
            );
        }
        assert_eq!(
            h.next(),
            (
                DONE,
                json!({"id": id, "value": {"state": "ok", "items": []}})
            )
        );
    }

    #[test]
    fn each_job_has_its_own_id_and_a_cli_error_is_reported() {
        let (h, fake) = (Harness::new(), Fake::new("error"));
        let first = h.start(&fake, &["review", "bad", "--plan"]).unwrap();
        assert_eq!(h.next(), (DONE, json!({"id": first, "error": "no suit"})));
        let second = h.start(&fake, &["review", "s", "--plan"]).unwrap();
        assert_ne!(first, second);
        assert_eq!(h.next().1["value"]["state"], "ok");
    }

    #[test]
    fn only_the_two_long_commands_are_jobs() {
        let (h, fake) = (Harness::new(), Fake::new("shapes"));
        for args in [
            &["list"][..],
            &["usage"],
            &["review", "s"],
            &["review", "s", "--answer"],
            &["review", "s", "--plan", "--yes"],
            &["delete", "s"],
        ] {
            let err = h.start(&fake, args).unwrap_err();
            assert!(matches!(err, SuitError::NotAllowed(_)), "{args:?}: {err:?}");
        }
    }

    #[test]
    fn a_suit_that_is_not_there_ends_the_job_with_an_error() {
        let h = Harness::new();
        let args = vec!["usage".to_string(), "--refresh".to_string()];
        let id = h
            .jobs
            .start(h.app.handle(), args, None, || {
                Err(SuitError::NotFound(String::new()))
            })
            .unwrap();
        let (name, done) = h.next();
        assert_eq!((name, &done["id"]), (DONE, &json!(id)));
        assert!(done["error"].as_str().unwrap().contains("not found"));
    }

    #[test]
    fn cancel_terminates_the_job_and_what_it_started() {
        let (h, fake) = (Harness::new(), Fake::new("cancel"));
        let id = h.start(&fake, &["review", "hang", "--plan"]).unwrap();
        let grandchild = fake.grandchild();
        let asked = Instant::now();
        h.jobs.cancel(id);
        assert_eq!(h.next(), (DONE, json!({"id": id, "error": "cancelled"})));
        // SIGTERM was enough: no 2 s wait.
        assert!(asked.elapsed() < Duration::from_millis(1500));
        assert!(gone(&grandchild, Duration::from_secs(1)));
        // A job that is over, or never was, is not an error.
        h.jobs.cancel(id);
        h.jobs.cancel(9999);
    }

    #[test]
    fn a_job_that_ignores_sigterm_is_killed_after_two_seconds() {
        let (h, fake) = (Harness::new(), Fake::new("stubborn"));
        let id = h.start(&fake, &["review", "stubborn", "--plan"]).unwrap();
        let grandchild = fake.grandchild();
        let asked = Instant::now();
        h.jobs.cancel(id);
        assert_eq!(h.next().1["error"], "cancelled");
        let took = asked.elapsed();
        assert!(
            took >= Duration::from_secs(2) && took < Duration::from_secs(8),
            "{took:?}"
        );
        assert!(gone(&grandchild, Duration::from_secs(1)));
    }

    #[test]
    fn a_job_past_its_limit_is_stopped() {
        let (h, fake) = (Harness::new(), Fake::new("limit"));
        let limit = Some(Duration::from_millis(500));
        h.start_within(&fake, &["review", "hang", "--plan"], limit)
            .unwrap();
        let grandchild = fake.grandchild();
        let error = h.next().1["error"].as_str().unwrap().to_string();
        assert!(error.contains("did not answer"), "{error}");
        assert!(gone(&grandchild, Duration::from_secs(1)));
    }

    #[test]
    fn a_plan_has_ten_minutes_and_a_refresh_has_no_limit() {
        let limit = |args: &[&str]| {
            let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
            classify(&args).unwrap().limit
        };
        assert_eq!(
            limit(&["review", "s", "--plan"]),
            Some(Duration::from_secs(600))
        );
        assert_eq!(limit(&["usage", "--refresh"]), None);
    }

    #[test]
    fn the_kill_left_behind_on_quit_needs_no_one() {
        use std::os::unix::process::ExitStatusExt;
        let mut child = Command::new("/bin/sh")
            .args(["-c", "trap '' TERM; echo ready; sleep 30"])
            .stdout(std::process::Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        // Once it says so, SIGTERM is ignored.
        let mut ready = [0; 6];
        std::io::Read::read_exact(child.stdout.as_mut().unwrap(), &mut ready).unwrap();
        let asked = Instant::now();
        stop_and_leave(child.id());
        assert_eq!(child.wait().unwrap().signal(), Some(9));
        let took = asked.elapsed();
        assert!(
            took >= Duration::from_secs(2) && took < Duration::from_secs(8),
            "{took:?}"
        );
    }

    #[test]
    fn quitting_stops_the_jobs_without_waiting_for_them() {
        let (h, fake) = (Harness::new(), Fake::new("quit"));
        h.start(&fake, &["review", "stubborn", "--plan"]).unwrap();
        let grandchild = fake.grandchild();
        let quit = Instant::now();
        h.jobs.quit();
        assert!(quit.elapsed() < Duration::from_millis(500));
        assert!(gone(&grandchild, Duration::from_secs(6)));
    }
}
