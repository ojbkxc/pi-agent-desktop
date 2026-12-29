//! Synthetic, isolated SQLite benchmark; no real model/workspace data.
//! Measures logical group latency (all commands in a group acknowledged),
//! not individual's service time or a customer-facing workload.
use std::{
    path::PathBuf,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use team_domain::{ApplyOutcome, Command, Envelope, SCHEMA_VERSION};
use team_store::{Genesis, TeamStore, MAX_BATCH_COMMANDS, MAX_EVENTS};

struct TempDir(PathBuf);
impl TempDir {
    fn new() -> Self {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path =
            std::env::temp_dir().join(format!("team-store-bench-{}-{now}", std::process::id()));
        std::fs::create_dir(&path).expect("new isolated benchmark directory");
        Self(path)
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn percentile(sorted: &[u128], percentile: usize) -> f64 {
    let index = sorted
        .len()
        .saturating_mul(percentile)
        .div_ceil(100)
        .saturating_sub(1);
    sorted[index] as f64 / 1_000_000.0
}

fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    assert!(
        args.len() <= 3,
        "usage: batch_bench [single|batch] [events] [group_size]"
    );
    let mode = args.first().map(String::as_str).unwrap_or("single");
    let total: usize = args.get(1).map(|arg| arg.parse().unwrap()).unwrap_or(512);
    let group_size: usize = args.get(2).map(|arg| arg.parse().unwrap()).unwrap_or(16);
    assert!(matches!(mode, "single" | "batch"));
    assert!((1..=MAX_EVENTS).contains(&total) && (1..=MAX_BATCH_COMMANDS).contains(&group_size));
    let temp = TempDir::new();
    let path = temp.0.join("bench.sqlite3");
    let genesis = Genesis {
        team_id: "bench-team".into(),
        incarnation_id: "bench-epoch".into(),
        capacity: 64,
    };
    let mut store = TeamStore::create(&path, genesis.clone()).unwrap();
    // Build the same logical workload outside the timed section in every mode.
    let workload: Vec<Envelope> = (0..total)
        .map(|i| Envelope {
            schema_version: SCHEMA_VERSION,
            team_id: genesis.team_id.clone(),
            incarnation_id: genesis.incarnation_id.clone(),
            expected_revision: i as u64,
            command_id: format!("command-{i:08}"),
            command: Command::RegisterTask {
                task_id: format!("task-{i:08}"),
            },
        })
        .collect();
    let mut latencies = Vec::new();
    let start = Instant::now();
    for group in workload.chunks(group_size) {
        let step = Instant::now();
        if mode == "batch" {
            let outcomes = store.apply_batch(group.to_vec()).unwrap();
            assert_eq!(outcomes.len(), group.len());
            assert!(outcomes
                .iter()
                .all(|result| matches!(result, ApplyOutcome::Applied(_))));
        } else {
            for command in group {
                assert!(matches!(
                    store.apply(command.clone()).unwrap(),
                    ApplyOutcome::Applied(_)
                ));
            }
        }
        latencies.push(step.elapsed().as_nanos());
    }
    let elapsed = start.elapsed().as_secs_f64();
    latencies.sort_unstable();
    drop(store);
    let bytes = std::fs::metadata(&path).unwrap().len();
    let mut reopened = TeamStore::open(&path, genesis).unwrap();
    assert_eq!(reopened.load().unwrap().revision(), total as u64);
    println!(
        "mode={mode} events={total} group_size={group_size} groups={} elapsed_s={elapsed:.6} throughput_eps={:.2} p50_group_ms={:.3} p95_group_ms={:.3} p99_group_ms={:.3} db_bytes={bytes}",
        latencies.len(), total as f64 / elapsed, percentile(&latencies, 50), percentile(&latencies, 95), percentile(&latencies, 99)
    );
}
