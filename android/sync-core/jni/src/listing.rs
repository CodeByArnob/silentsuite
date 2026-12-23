// SPDX-License-Identifier: GPL-3.0-only

//! Lets the caller's sync thread host `runner::run`. The runner lives on its own
//! thread and asks for one step at a time, so provider work, leases, interrupts and
//! exceptions all stay on the caller's thread. Only integers cross the boundary: the
//! caller numbers each UID, revision and cursor, and the core compares the numbers.
//! The command and reply values mirror RustListing.kt.

use silentsuite_sync_core::runner::{self, Outcome, Page, Source};
use silentsuite_sync_core::{Action, Applied, Collection, Destination, Item, Listing, Local};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

// Commands are `argument << 4 | code`.
const CHECK: i64 = 1;
const FETCH: i64 = 2;
const LOCAL: i64 = 3;
const APPLY: i64 = 4;
const KEEP_EDIT: i64 = 5;
const MARK_FAILED: i64 = 6;
const SAVE_CURSOR: i64 = 7;
const POST_PROCESS: i64 = 8;
const COMPLETE: i64 = 9;
const CLEAR_FAILED: i64 = 10;
const DONE: i64 = 11;
/// The run ended without an outcome. Never a result to act on.
const BROKEN: i64 = -1;

// Replies. FETCH answers `cursor << 1 | done`, with cursor 0 for none.
const LOCAL_ECHO: i64 = 1;
const LOCAL_PENDING: i64 = 1 << 1;
const LOCAL_CONTACT_CURRENT: i64 = 1 << 2;
const APPLY_INVALID: i64 = 1;

/// The caller closed the run, or a task item was invalid.
struct Stopped;

struct Row {
    uid: String,
    etag: String,
    deleted: bool,
}

struct Answer {
    value: i64,
    rows: Vec<Row>,
}

struct Rows {
    rows: Vec<Row>,
    /// First row with this UID and revision. A repeat of both is the same item.
    index: HashMap<(String, String), i64>,
    cursor: Option<String>,
    done: bool,
}

impl Page for Rows {
    fn items(&self) -> Vec<Item<'_>> {
        self.rows
            .iter()
            .map(|row| Item {
                uid: &row.uid,
                etag: &row.etag,
                deleted: row.deleted,
            })
            .collect()
    }

    fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref()
    }

    fn done(&self) -> bool {
        self.done
    }
}

fn number(id: &str) -> i64 {
    id.parse().expect("an ID the caller numbered")
}

fn optional(id: i64) -> Option<String> {
    (id != 0).then(|| id.to_string())
}

struct Host {
    commands: Sender<i64>,
    answers: Receiver<Answer>,
    page: Option<Rc<Rows>>,
}

impl Host {
    fn ask(&mut self, code: i64, argument: i64) -> Result<Answer, Stopped> {
        self.commands
            .send(argument << 4 | code)
            .map_err(|_| Stopped)?;
        self.answers.recv().map_err(|_| Stopped)
    }

    fn tell(&mut self, code: i64, argument: i64) -> Result<(), Stopped> {
        self.ask(code, argument).map(|_| ())
    }

    fn row(&self, item: &Item<'_>) -> i64 {
        let page = self.page.as_ref().expect("a fetched page");
        page.index[&(item.uid.to_owned(), item.etag.to_owned())]
    }
}

impl Destination for Host {
    type Error = Stopped;

    fn check_run(&mut self) -> Result<(), Stopped> {
        self.tell(CHECK, 0)
    }

    fn local<'a>(&'a mut self, item: &'a Item<'_>) -> Result<Local<'a>, Stopped> {
        let flags = self.ask(LOCAL, self.row(item))?.value;
        Ok(Local {
            pending_upload_etag: (flags & LOCAL_ECHO != 0).then_some(item.etag),
            pending: flags & LOCAL_PENDING != 0,
            contact_etag: (flags & LOCAL_CONTACT_CURRENT != 0).then_some(item.etag),
        })
    }

    fn apply(&mut self, item: &Item<'_>, action: Action) -> Result<Applied<Stopped>, Stopped> {
        // The provider still makes its own reuse checks, so may_reuse is not sent.
        let code = match action {
            Action::Apply { .. } => APPLY,
            Action::KeepEdit => KEEP_EDIT,
        };
        Ok(match self.ask(code, self.row(item))?.value {
            APPLY_INVALID => Applied::Invalid(Stopped),
            _ => Applied::Persisted,
        })
    }

    fn mark_failure(&mut self, uid: &str) -> Result<(), Stopped> {
        self.tell(MARK_FAILED, number(uid))
    }

    fn save_cursor(&mut self, cursor: &str) -> Result<(), Stopped> {
        self.tell(SAVE_CURSOR, number(cursor))
    }

    fn post_process(&mut self) -> Result<(), Stopped> {
        self.tell(POST_PROCESS, 0)
    }

    fn complete(&mut self, cursor: Option<&str>) -> Result<(), Stopped> {
        self.tell(COMPLETE, cursor.map_or(0, number))
    }

    fn clear_failure(&mut self, uid: &str) -> Result<(), Stopped> {
        self.tell(CLEAR_FAILED, number(uid))
    }
}

impl Source for Host {
    type Page = Rows;

    fn fetch(&mut self, cursor: Option<&str>) -> Result<Rc<Rows>, Stopped> {
        let answer = self.ask(FETCH, cursor.map_or(0, number))?;
        let mut index = HashMap::new();
        for (position, row) in (0..).zip(&answer.rows) {
            index
                .entry((row.uid.clone(), row.etag.clone()))
                .or_insert(position);
        }
        let page = Rc::new(Rows {
            rows: answer.rows,
            index,
            cursor: optional(answer.value >> 1),
            done: answer.value & 1 != 0,
        });
        self.page = Some(Rc::clone(&page));
        Ok(page)
    }
}

struct Start {
    collection: Collection,
    shared: Option<String>,
    remote: Option<String>,
    rebuild: bool,
    blocked: HashSet<String>,
}

fn host(start: Start, commands: Sender<i64>, answers: Receiver<Answer>) {
    let mut host = Host {
        commands,
        answers,
        page: None,
    };
    let listing = Listing::new(start.collection, start.shared, start.rebuild, start.blocked);
    let Ok(outcome) = runner::run(listing, start.remote.as_deref(), &mut host) else {
        return;
    };
    let (kind, count) = match outcome {
        Outcome::Complete => (0, 0),
        Outcome::Skipped => (1, 0),
        Outcome::Stalled => (2, 0),
        Outcome::Unresolved(count) => (3, count as i64),
    };
    let _ = host.commands.send((count << 2 | kind) << 4 | DONE);
}

enum State {
    /// Collecting the failed UIDs before the first step.
    New(Start),
    Running(Sender<Answer>, Receiver<i64>),
    Ended,
}

pub struct Run {
    state: State,
    rows: Vec<Row>,
}

impl Run {
    fn next(&mut self, value: i64) -> i64 {
        self.state = match std::mem::replace(&mut self.state, State::Ended) {
            State::New(start) => {
                let (answer, answers) = channel();
                let (command, commands) = channel();
                std::thread::spawn(move || host(start, command, answers));
                State::Running(answer, commands)
            }
            State::Running(answer, commands) => {
                let rows = std::mem::take(&mut self.rows);
                if answer.send(Answer { value, rows }).is_err() {
                    return BROKEN;
                }
                State::Running(answer, commands)
            }
            State::Ended => return BROKEN,
        };
        let State::Running(_, commands) = &self.state else {
            return BROKEN;
        };
        let command = commands.recv().unwrap_or(BROKEN);
        if command == BROKEN || command & 15 == DONE {
            self.state = State::Ended;
        }
        command
    }
}

static NEXT: AtomicI64 = AtomicI64::new(1);
static RUNS: Mutex<Option<HashMap<i64, Arc<Mutex<Run>>>>> = Mutex::new(None);

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn find(handle: i64) -> Option<Arc<Mutex<Run>>> {
    locked(&RUNS).as_ref()?.get(&handle).cloned()
}

/// Returns 0 for an unknown collection type.
pub fn start(collection: i32, shared: i64, remote: i64, rebuild: bool) -> i64 {
    let collection = match collection {
        0 => Collection::Calendar,
        1 => Collection::Tasks,
        2 => Collection::AddressBook { writable: true },
        3 => Collection::AddressBook { writable: false },
        _ => return 0,
    };
    let run = Run {
        state: State::New(Start {
            collection,
            shared: optional(shared),
            remote: optional(remote),
            rebuild,
            blocked: HashSet::new(),
        }),
        rows: Vec::new(),
    };
    let handle = NEXT.fetch_add(1, Ordering::Relaxed);
    locked(&RUNS)
        .get_or_insert_with(HashMap::new)
        .insert(handle, Arc::new(Mutex::new(run)));
    handle
}

/// Name an item whose last download failed. Only before the first step.
pub fn block(handle: i64, uid: i64) {
    let Some(run) = find(handle) else { return };
    let mut run = locked(&run);
    if let State::New(start) = &mut run.state {
        start.blocked.insert(uid.to_string());
    }
}

/// Add one row of the page that the next FETCH reply describes, in server order.
pub fn row(handle: i64, uid: i64, etag: i64, deleted: bool) {
    if let Some(run) = find(handle) {
        locked(&run).rows.push(Row {
            uid: uid.to_string(),
            etag: etag.to_string(),
            deleted,
        });
    }
}

/// Answer the previous command and wait for the next one. The first answer is ignored.
pub fn next(handle: i64, answer: i64) -> i64 {
    // The registry lock is not held here, so parallel collections do not wait for each other.
    find(handle).map_or(BROKEN, |run| locked(&run).next(answer))
}

/// Ends the run at its current step, if it is still going. Needed after every run.
pub fn close(handle: i64) {
    if let Some(runs) = locked(&RUNS).as_mut() {
        runs.remove(&handle);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(command: i64) -> (i64, i64) {
        (command & 15, command >> 4)
    }

    /// Answers CHECK itself and returns the next command that does something.
    fn advance(handle: i64, answer: i64) -> (i64, i64) {
        let mut command = next(handle, answer);
        while command == CHECK {
            command = next(handle, 0);
        }
        step(command)
    }

    #[test]
    fn one_page_applies_every_row_then_certifies() {
        let run = start(0, 7, 9, false);
        assert_eq!(advance(run, 0), (FETCH, 7));
        row(run, 21, 31, false);
        row(run, 22, 32, true);
        assert_eq!(advance(run, 9 << 1 | 1), (LOCAL, 0));
        assert_eq!(advance(run, 0), (APPLY, 0));
        assert_eq!(advance(run, 0), (LOCAL, 1));
        assert_eq!(advance(run, 0), (APPLY, 1));
        assert_eq!(advance(run, 0), (SAVE_CURSOR, 9));
        assert_eq!(advance(run, 0), (POST_PROCESS, 0));
        assert_eq!(advance(run, 0), (COMPLETE, 9));
        assert_eq!(advance(run, 0), (DONE, 0));
        assert_eq!(next(run, 0), BROKEN);
        close(run);
    }

    #[test]
    fn repeated_uid_on_one_page_reaches_each_revision() {
        let run = start(0, 0, 9, false);
        assert_eq!(advance(run, 0), (FETCH, 0));
        row(run, 21, 31, false);
        row(run, 21, 33, false);
        assert_eq!(advance(run, 9 << 1 | 1), (LOCAL, 0));
        assert_eq!(advance(run, LOCAL_ECHO), (LOCAL, 1));
        assert_eq!(advance(run, 0), (APPLY, 1));
        close(run);
    }

    #[test]
    fn invalid_item_is_marked_and_reported_without_certifying() {
        let run = start(0, 7, 9, false);
        assert_eq!(advance(run, 0), (FETCH, 7));
        row(run, 21, 31, false);
        assert_eq!(advance(run, 9 << 1 | 1), (LOCAL, 0));
        assert_eq!(advance(run, 0), (APPLY, 0));
        assert_eq!(advance(run, APPLY_INVALID), (MARK_FAILED, 21));
        assert_eq!(advance(run, 0), (DONE, 1 << 2 | 3));
        close(run);
    }

    #[test]
    fn failed_item_with_a_pending_edit_is_left_alone_on_replay() {
        let run = start(0, 9, 9, false);
        block(run, 21);
        assert_eq!(advance(run, 0), (FETCH, 0));
        row(run, 21, 31, false);
        row(run, 22, 32, false);
        assert_eq!(advance(run, 9 << 1 | 1), (LOCAL, 0));
        assert_eq!(advance(run, LOCAL_PENDING), (LOCAL, 1));
        assert_eq!(advance(run, LOCAL_PENDING), (KEEP_EDIT, 1));
        assert_eq!(advance(run, 0), (DONE, 1 << 2 | 3));
        close(run);
    }

    #[test]
    fn unchanged_token_never_fetches() {
        let run = start(0, 9, 9, false);
        assert_eq!(advance(run, 0), (POST_PROCESS, 0));
        assert_eq!(advance(run, 0), (DONE, 1));
        close(run);
    }

    #[test]
    fn closing_early_ends_the_run_and_its_handle() {
        let run = start(0, 0, 9, false);
        assert_eq!(advance(run, 0), (FETCH, 0));
        close(run);
        assert_eq!(next(run, 0), BROKEN);
        assert_eq!(start(4, 0, 0, false), 0);
    }

    #[test]
    fn invalid_task_ends_without_an_outcome() {
        let run = start(1, 0, 9, false);
        assert_eq!(advance(run, 0), (FETCH, 0));
        row(run, 21, 31, false);
        assert_eq!(advance(run, 9 << 1 | 1), (LOCAL, 0));
        assert_eq!(advance(run, 0), (APPLY, 0));
        assert_eq!(advance(run, APPLY_INVALID), (15, -1));
        close(run);
    }
}
