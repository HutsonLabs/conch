//! Processes left running in a worktree: dev servers, watchers, language servers.
//!
//! Python: kit/bin/kit `process_table`, `processes_in`, `reap`.

use std::collections::HashMap;
use std::path::Path;
use std::time::{Duration, Instant};

use super::run::Cmd;

/// One process: its parent, whether it holds a terminal, whether it's a zombie, its cwd.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proc {
    pub ppid: i32,
    pub tty: bool,
    pub zombie: bool,
    pub cwd: Option<String>,
}

/// This user's processes: pid → [`Proc`]. Linux reads /proc; macOS asks `ps` for the tree and
/// terminals and `lsof` for working directories.
pub fn process_table() -> HashMap<i32, Proc> {
    let mut table = HashMap::new();
    if cfg!(target_os = "linux") {
        let Ok(rd) = std::fs::read_dir("/proc") else { return table };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(pid) = name.parse::<i32>() else { continue };
            let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { continue };
            let Some(close) = stat.rfind(')') else { continue };
            let f: Vec<&str> = stat.get(close + 2..).unwrap_or("").split_whitespace().collect();
            let (Some(state), Some(ppid), Some(tty)) = (f.first(), f.get(1).and_then(|x| x.parse().ok()), f.get(4).and_then(|x| x.parse::<i64>().ok())) else {
                continue;
            };
            let cwd = std::fs::read_link(format!("/proc/{pid}/cwd")).ok().map(|p| p.to_string_lossy().into_owned());
            table.insert(pid, Proc { ppid, tty: tty != 0, zombie: *state == "Z", cwd });
        }
        return table;
    }
    let ps = Cmd::new("ps").args(["-A", "-o", "pid=,ppid=,tty=,stat="]).output();
    if ps.code == 127 {
        return table;
    }
    // SAFETY: getuid has no preconditions.
    let uid = unsafe { libc::getuid() };
    let lsof = Cmd::new("lsof").args(["-n", "-P", "-w", "-a", "-u", &uid.to_string(), "-d", "cwd", "-F", "pn"]).output();
    let mut cwds: HashMap<i32, String> = HashMap::new();
    let mut pid: Option<i32> = None;
    for line in lsof.stdout.lines() {
        if let Some(p) = line.strip_prefix('p') {
            pid = p.parse().ok();
        } else if let (Some(n), Some(p)) = (line.strip_prefix('n'), pid) {
            cwds.insert(p, n.to_string());
        }
    }
    for line in ps.stdout.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 4 {
            continue;
        }
        let (Ok(p), Ok(pp)) = (parts[0].parse::<i32>(), parts[1].parse::<i32>()) else { continue };
        let tty = !matches!(parts[2], "??" | "-" | "?");
        table.insert(p, Proc { ppid: pp, tty, zombie: parts[3].contains('Z'), cwd: cwds.get(&p).cloned() });
    }
    table
}

/// This process and its ancestors.
pub fn own_line(table: &HashMap<i32, Proc>) -> std::collections::HashSet<i32> {
    let mut spared = std::collections::HashSet::new();
    let mut p = std::process::id() as i32;
    while p != 0 && spared.insert(p) {
        p = table.get(&p).map_or(0, |x| x.ppid);
    }
    spared
}

/// Whether `cwd` is `target` or under it.
pub fn under(cwd: &str, target: &str) -> bool {
    cwd == target || cwd.starts_with(&format!("{target}/"))
}

/// Pids whose working directory is at or under `path`: detached ones only (a process holding a
/// terminal is the user's), never kit's own line.
pub fn processes_in(path: &Path) -> Vec<i32> {
    let target = super::repo::resolve(path).to_string_lossy().into_owned();
    let table = process_table();
    let spared = own_line(&table);
    let mut found: Vec<i32> = table
        .iter()
        .filter(|(pid, p)| !spared.contains(pid) && !p.tty && !p.zombie && p.cwd.as_deref().is_some_and(|c| under(c, &target)))
        .map(|(pid, _)| *pid)
        .collect();
    found.sort();
    found
}

/// SIGTERM what runs in `path`, SIGKILL whatever is still there after `grace` seconds. The pids.
pub fn reap(path: &Path, grace: f64) -> Vec<i32> {
    let pids = processes_in(path);
    if pids.is_empty() {
        return pids;
    }
    let send = |ps: &[i32], sig| {
        for p in ps {
            // SAFETY: kill(2) on a pid; errors (gone, not ours) are ignored as Python does.
            unsafe {
                libc::kill(*p, sig);
            }
        }
    };
    send(&pids, libc::SIGTERM);
    let mut left: Vec<i32> = pids.clone();
    let deadline = Instant::now() + Duration::from_secs_f64(grace);
    while !left.is_empty() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
        let now = processes_in(path);
        left.retain(|p| now.contains(p));
    }
    send(&left, libc::SIGKILL);
    pids
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn under_is_by_component() {
        assert!(under("/a/b", "/a/b"));
        assert!(under("/a/b/c", "/a/b"));
        assert!(!under("/a/bc", "/a/b"));
    }

    #[test]
    fn the_table_holds_this_process() {
        let t = process_table();
        assert!(t.contains_key(&(std::process::id() as i32)));
        assert!(own_line(&t).contains(&(std::process::id() as i32)));
    }
}
