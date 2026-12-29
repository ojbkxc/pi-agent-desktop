use team_domain::*;

fn team(capacity: usize) -> Team {
    Team::new("team".into(), "inc-1".into(), capacity).unwrap()
}

fn attempt(task: &str, assignment: &str, id: &str, worker: &str) -> AttemptRef {
    AttemptRef {
        task_id: task.into(),
        assignment_id: assignment.into(),
        attempt_id: id.into(),
        worker_id: worker.into(),
    }
}

fn env(team: &Team, id: &str, command: Command) -> Envelope {
    Envelope {
        schema_version: SCHEMA_VERSION,
        team_id: "team".into(),
        incarnation_id: "inc-1".into(),
        expected_revision: team.revision(),
        command_id: id.into(),
        command,
    }
}

fn run(team: &mut Team, command: Command) -> Event {
    let envelope = env(team, &format!("cmd-{}", team.revision()), command);
    match team.apply(envelope).unwrap() {
        ApplyOutcome::Applied(event) => event,
        _ => panic!("fresh command should apply"),
    }
}

fn fail(team: &mut Team, command: Command, expected: Error) {
    let before = team.clone();
    let envelope = env(team, &format!("bad-{}", team.revision()), command);
    assert_eq!(team.apply(envelope), Err(expected));
    assert_eq!(*team, before, "failed transitions must be atomic");
}

fn register(team: &mut Team, task: &str) {
    run(
        team,
        Command::RegisterTask {
            task_id: task.into(),
        },
    );
}
fn admit(team: &mut Team, identity: &AttemptRef) {
    run(
        team,
        Command::AdmitAttempt {
            identity: identity.clone(),
        },
    );
}

#[test]
fn uncertain_delivery_contact_loss_and_idle_do_not_release_capacity() {
    let mut t = team(1);
    register(&mut t, "t1");
    register(&mut t, "t2");
    let a = attempt("t1", "as1", "a1", "w1");
    let b = attempt("t2", "as2", "a2", "w2");
    admit(&mut t, &a);
    run(
        &mut t,
        Command::RecordDelivery {
            identity: a.clone(),
            delivery: Delivery::Uncertain,
        },
    );
    run(
        &mut t,
        Command::ObserveHost {
            identity: a.clone(),
            host: Host::Unreachable,
        },
    );
    run(
        &mut t,
        Command::ObserveActivity {
            identity: a.clone(),
            activity: Activity::Idle,
        },
    );
    fail(
        &mut t,
        Command::AdmitAttempt {
            identity: b.clone(),
        },
        Error::CapacityExceeded,
    );
    fail(
        &mut t,
        Command::ReconcileAttempt {
            identity: a.clone(),
            disposition: Reconciliation::NotSent,
        },
        Error::InvalidTransition,
    );
    fail(
        &mut t,
        Command::ReconcileAttempt {
            identity: a.clone(),
            disposition: Reconciliation::Exited,
        },
        Error::InvalidTransition,
    );
    run(
        &mut t,
        Command::RequestCancel {
            identity: a.clone(),
        },
    );
    assert_eq!(t.occupied_slots(), 1);
    run(
        &mut t,
        Command::ObserveHost {
            identity: a.clone(),
            host: Host::Exited,
        },
    );
    assert_eq!(t.occupied_slots(), 1);
    assert_eq!(t.accepted_result("t1"), None);
    run(
        &mut t,
        Command::ReconcileAttempt {
            identity: a.clone(),
            disposition: Reconciliation::Exited,
        },
    );
    assert_eq!(t.occupied_slots(), 0);
    assert_eq!(
        t.attempt("a1").unwrap().delivery,
        Delivery::Uncertain,
        "explicit closure does not rewrite an unknown receipt"
    );
    admit(&mut t, &b);
}

#[test]
fn result_report_acceptance_and_host_exit_are_distinct_facts() {
    let mut t = team(2);
    register(&mut t, "t1");
    let a = attempt("t1", "as1", "a1", "w1");
    admit(&mut t, &a);
    run(
        &mut t,
        Command::RecordDelivery {
            identity: a.clone(),
            delivery: Delivery::Sent,
        },
    );
    run(
        &mut t,
        Command::ObserveHost {
            identity: a.clone(),
            host: Host::Alive,
        },
    );
    run(
        &mut t,
        Command::ReportResult {
            identity: a.clone(),
            result_id: "result".into(),
        },
    );
    assert_eq!(t.accepted_result("t1"), None);
    fail(
        &mut t,
        Command::AcceptResult {
            identity: a.clone(),
            result_id: "result".into(),
            reviewer_id: "w1".into(),
        },
        Error::SelfAcceptance,
    );
    fail(
        &mut t,
        Command::AcceptResult {
            identity: a.clone(),
            result_id: "wrong".into(),
            reviewer_id: "lead".into(),
        },
        Error::InvalidTransition,
    );
    run(
        &mut t,
        Command::AcceptResult {
            identity: a.clone(),
            result_id: "result".into(),
            reviewer_id: "lead".into(),
        },
    );
    assert_eq!(t.accepted_result("t1"), Some("result"));
    assert_eq!(t.occupied_slots(), 1);
    assert_eq!(t.attempt("a1").unwrap().host, Host::Alive);
    assert_eq!(t.attempt("a1").unwrap().activity, Activity::Unknown);
    run(
        &mut t,
        Command::ObserveHost {
            identity: a.clone(),
            host: Host::Exited,
        },
    );
    run(
        &mut t,
        Command::ReconcileAttempt {
            identity: a.clone(),
            disposition: Reconciliation::Exited,
        },
    );
    assert_eq!(t.occupied_slots(), 0);
    fail(
        &mut t,
        Command::AdmitAttempt {
            identity: attempt("t1", "as1", "a2", "w1"),
        },
        Error::TaskAccepted,
    );
}

#[test]
fn pending_result_is_reviewed_before_reassignment_and_old_attempt_cannot_mutate_new() {
    let mut t = team(1);
    register(&mut t, "t1");
    let a = attempt("t1", "as1", "a1", "w1");
    let b = attempt("t1", "as2", "a2", "w2");
    admit(&mut t, &a);
    run(
        &mut t,
        Command::ReportResult {
            identity: a.clone(),
            result_id: "r1".into(),
        },
    );
    run(
        &mut t,
        Command::ObserveHost {
            identity: a.clone(),
            host: Host::Exited,
        },
    );
    run(
        &mut t,
        Command::ReconcileAttempt {
            identity: a.clone(),
            disposition: Reconciliation::Exited,
        },
    );
    fail(
        &mut t,
        Command::AdmitAttempt {
            identity: b.clone(),
        },
        Error::ResultPending,
    );
    run(
        &mut t,
        Command::RejectResult {
            identity: a.clone(),
            result_id: "r1".into(),
            reviewer_id: "lead".into(),
        },
    );
    admit(&mut t, &b);
    fail(
        &mut t,
        Command::AcceptResult {
            identity: a.clone(),
            result_id: "r1".into(),
            reviewer_id: "lead".into(),
        },
        Error::InvalidTransition,
    );
    let mut forged = b.clone();
    forged.worker_id = "w1".into();
    fail(
        &mut t,
        Command::RecordDelivery {
            identity: forged,
            delivery: Delivery::NotSent,
        },
        Error::InvalidIdentity,
    );
    assert_eq!(t.occupied_slots(), 1);
    assert_eq!(t.attempt("a2").unwrap().delivery, Delivery::Pending);
}

#[test]
fn proven_unsent_admission_closes_and_stale_receipts_cannot_free_new_worker_slot() {
    let mut t = team(2);
    register(&mut t, "t1");
    register(&mut t, "t2");
    let a = attempt("t1", "as1", "a1", "w1");
    admit(&mut t, &a);
    fail(
        &mut t,
        Command::AdmitAttempt {
            identity: attempt("t2", "as2", "a2", "w1"),
        },
        Error::WorkerBusy,
    );
    run(
        &mut t,
        Command::RecordDelivery {
            identity: a.clone(),
            delivery: Delivery::Uncertain,
        },
    );
    run(
        &mut t,
        Command::ReconcileAttempt {
            identity: a.clone(),
            disposition: Reconciliation::NotSent,
        },
    );
    fail(
        &mut t,
        Command::AdmitAttempt {
            identity: attempt("t1", "as1", "a2", "other"),
        },
        Error::IdentityCollision,
    );
    let b = attempt("t1", "as1", "a2", "w1");
    admit(&mut t, &b);
    fail(
        &mut t,
        Command::RecordDelivery {
            identity: a.clone(),
            delivery: Delivery::NotSent,
        },
        Error::InvalidTransition,
    );
    assert_eq!(t.occupied_slots(), 1);
    run(
        &mut t,
        Command::RecordDelivery {
            identity: b,
            delivery: Delivery::NotSent,
        },
    );
    assert_eq!(t.occupied_slots(), 0);
}

#[test]
fn identity_revision_idempotency_and_replay_are_deterministic() {
    let mut t = team(1);
    let registration = env(
        &t,
        "register",
        Command::RegisterTask {
            task_id: "t1".into(),
        },
    );
    let first = match t.apply(registration.clone()).unwrap() {
        ApplyOutcome::Applied(event) => event,
        _ => unreachable!(),
    };
    let a = attempt("t1", "as1", "a1", "w1");
    let second = run(
        &mut t,
        Command::AdmitAttempt {
            identity: a.clone(),
        },
    );
    assert_eq!(
        t.apply(registration.clone()),
        Ok(ApplyOutcome::Duplicate { revision: 1 })
    );
    let before = t.clone();
    let mut conflict = registration.clone();
    conflict.command = Command::RegisterTask {
        task_id: "t2".into(),
    };
    assert_eq!(t.apply(conflict), Err(Error::DuplicateCommandConflict));
    let mut stale = env(
        &t,
        "stale",
        Command::RecordDelivery {
            identity: a.clone(),
            delivery: Delivery::Sent,
        },
    );
    stale.expected_revision = 1;
    assert_eq!(
        t.apply(stale.clone()),
        Err(Error::RevisionConflict { current: 2 })
    );
    stale.expected_revision = 2;
    stale.incarnation_id = "inc-old".into();
    assert_eq!(t.apply(stale), Err(Error::InvalidIdentity));
    assert_eq!(t, before);
    assert_eq!(
        Team::replay(
            "team".into(),
            "inc-1".into(),
            1,
            [first.clone(), second.clone()]
        )
        .unwrap(),
        before
    );
    assert_eq!(
        Team::replay("team".into(), "inc-1".into(), 1, [second.clone()]),
        Err(Error::ReplayConflict)
    );
    assert_eq!(
        Team::replay(
            "team".into(),
            "inc-1".into(),
            1,
            [first.clone(), first, second]
        ),
        Err(Error::ReplayConflict)
    );
}

#[test]
fn crash_replay_preserves_durable_pending_admission_and_does_not_allocate_again() {
    let mut t = team(1);
    let first = run(
        &mut t,
        Command::RegisterTask {
            task_id: "t1".into(),
        },
    );
    let identity = attempt("t1", "as1", "a1", "w1");
    let admission = run(
        &mut t,
        Command::AdmitAttempt {
            identity: identity.clone(),
        },
    );
    let mut recovered =
        Team::replay("team".into(), "inc-1".into(), 1, [first, admission.clone()]).unwrap();
    assert_eq!(recovered, t);
    assert_eq!(recovered.attempt("a1").unwrap().delivery, Delivery::Pending);
    assert_eq!(recovered.occupied_slots(), 1);
    assert_eq!(
        recovered.apply(admission.envelope),
        Ok(ApplyOutcome::Duplicate { revision: 2 })
    );
    fail(
        &mut recovered,
        Command::AdmitAttempt {
            identity: attempt("t1", "as1", "a2", "w1"),
        },
        Error::TaskBusy,
    );
    run(
        &mut recovered,
        Command::ReconcileAttempt {
            identity,
            disposition: Reconciliation::NotSent,
        },
    );
    assert_eq!(recovered.occupied_slots(), 0);
}

#[test]
fn adversarial_receipts_preserve_invariants_and_replay_the_same_prefix() {
    // Deterministic seed, no dependency or clock. Generate out-of-order,
    // duplicate, mismatched and contradictory observations and review actions.
    let mut t = team(2);
    let mut events = vec![];
    for task in ["t1", "t2", "t3"] {
        events.push(run(
            &mut t,
            Command::RegisterTask {
                task_id: task.into(),
            },
        ));
    }
    let cases = [
        attempt("t1", "as1", "a1", "w1"),
        attempt("t2", "as2", "a2", "w2"),
        attempt("t3", "as3", "a3", "w3"),
        attempt("t1", "as4", "a4", "w2"),
        attempt("t2", "as5", "a5", "w1"),
    ];
    let mut seed = 0x1732f7d9u32;
    for i in 0..800 {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let identity = cases[(seed >> 16) as usize % cases.len()].clone();
        let command = match (seed >> 8) % 13 {
            0 => Command::AdmitAttempt { identity },
            1 => Command::RecordDelivery {
                identity,
                delivery: Delivery::Sent,
            },
            2 => Command::RecordDelivery {
                identity,
                delivery: Delivery::Uncertain,
            },
            3 => Command::RecordDelivery {
                identity,
                delivery: Delivery::NotSent,
            },
            4 => Command::ObserveHost {
                identity,
                host: Host::Alive,
            },
            5 => Command::ObserveHost {
                identity,
                host: Host::Unreachable,
            },
            6 => Command::ObserveHost {
                identity,
                host: Host::Exited,
            },
            7 => Command::ObserveActivity {
                identity,
                activity: Activity::Idle,
            },
            8 => Command::ReportResult {
                identity,
                result_id: "global-result".into(),
            },
            9 => Command::AcceptResult {
                identity,
                result_id: "global-result".into(),
                reviewer_id: "lead".into(),
            },
            10 => Command::ReconcileAttempt {
                identity,
                disposition: Reconciliation::Exited,
            },
            11 => Command::RequestCancel { identity },
            _ => Command::RejectResult {
                identity,
                result_id: "global-result".into(),
                reviewer_id: "lead".into(),
            },
        };
        let envelope = env(&t, &format!("fuzz-{i}"), command);
        let before = t.clone();
        match t.apply(envelope) {
            Ok(ApplyOutcome::Applied(event)) => events.push(event),
            Err(_) => assert_eq!(t, before, "rejected transition cannot mutate state"),
            _ => panic!("command IDs are unique"),
        }
        let active: Vec<_> = cases
            .iter()
            .filter_map(|identity| t.attempt(&identity.attempt_id))
            .filter(|attempt| !attempt.closed)
            .collect();
        assert_eq!(active.len(), t.occupied_slots());
        assert!(active.len() <= t.capacity());
        for worker in ["w1", "w2", "w3"] {
            assert!(
                active
                    .iter()
                    .filter(|a| a.identity.worker_id == worker)
                    .count()
                    <= 1
            );
        }
        for task in ["t1", "t2", "t3"] {
            assert!(active.iter().filter(|a| a.identity.task_id == task).count() <= 1);
            if let Some(result_id) = t.accepted_result(task) {
                assert!(cases
                    .iter()
                    .filter_map(|identity| t.attempt(&identity.attempt_id))
                    .any(|a| a.identity.task_id == task
                        && a.result_id.as_deref() == Some(result_id)
                        && a.acceptance == Acceptance::Accepted));
            }
        }
    }
    assert_eq!(
        Team::replay("team".into(), "inc-1".into(), 2, events).unwrap(),
        t
    );
}
