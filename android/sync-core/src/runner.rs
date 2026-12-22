/*
* Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
* All rights reserved. This program and the accompanying materials
* are made available under the terms of the GNU Public License v3.0
* which accompanies this distribution, and is available at
* http://www.gnu.org/licenses/gpl.html
*/
//! Drives one remote listing from the first request to certification, after
//! uploads or the read-only restore. Listing decides, this only orders the calls.

use crate::{Destination, Item, Listing, Progress};
use std::rc::Rc;

/// One SDK list response.
pub trait Page {
    /// Every row in server order, deleted ones included.
    fn items(&self) -> Vec<Item<'_>>;
    fn cursor(&self) -> Option<&str>;
    fn done(&self) -> bool;
}

/// Same adapter as the destination, so both share one cancellation and error type.
pub trait Source: Destination {
    type Page: Page;

    /// Request the page after `cursor`, or the first page for None. Keep a clone
    /// of the handle to reach payloads in `local` and `apply`: match both UID and
    /// etag, since a page may repeat a UID. Never turn an error into an empty page.
    fn fetch(&mut self, cursor: Option<&str>) -> Result<Rc<Self::Page>, Self::Error>;
}

/// Only Complete certified a listing. Any error means restart from durable state.
#[must_use]
#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Complete,
    /// The cursor already matched the collection. Post-processing still ran.
    Skipped,
    /// Some items still need a retry. Report a failed run.
    Unresolved(usize),
    /// The server could not finish the listing. Treat as a temporary server error.
    Stalled,
}

/// `remote_ctag` is the cached collection's token, read once before uploads as in
/// SyncManager's prepareFetch and kept for the whole listing.
pub fn run<S: Source>(
    mut listing: Listing,
    remote_ctag: Option<&str>,
    source: &mut S,
) -> Result<Outcome, S::Error> {
    loop {
        source.check_run()?;
        let progress = match listing.before_fetch(remote_ctag, source)? {
            Progress::More(request) => {
                let page = source.fetch(request.cursor())?;
                // The run may have been cancelled while the request was in flight.
                source.check_run()?;
                let items = page.items();
                request.apply_page(&items, page.cursor(), page.done(), source)?
            }
            finished => finished,
        };
        listing = match progress {
            Progress::More(next) => next,
            Progress::Complete => return Ok(Outcome::Complete),
            Progress::Skipped => return Ok(Outcome::Skipped),
            Progress::Unresolved(count) => return Ok(Outcome::Unresolved(count)),
            Progress::Stalled => return Ok(Outcome::Stalled),
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Action, Applied, Collection, Local};
    use std::collections::VecDeque;

    struct FakePage {
        rows: Vec<(&'static str, &'static str)>,
        cursor: Option<&'static str>,
        done: bool,
    }

    impl Page for FakePage {
        fn items(&self) -> Vec<Item<'_>> {
            self.rows
                .iter()
                .map(|(uid, _)| Item {
                    uid,
                    etag: "v1",
                    deleted: false,
                })
                .collect()
        }

        fn cursor(&self) -> Option<&str> {
            self.cursor
        }

        fn done(&self) -> bool {
            self.done
        }
    }

    #[derive(Default)]
    struct Fake {
        /// Fetching past the last page fails like a lost connection.
        pages: VecDeque<FakePage>,
        page: Option<Rc<FakePage>>,
        events: Vec<String>,
        checks: usize,
        /// Counted from 1, 0 never cancels.
        cancel_at: usize,
        malformed: Option<&'static str>,
    }

    impl Fake {
        fn new(pages: Vec<FakePage>) -> Self {
            Self {
                pages: pages.into(),
                ..Self::default()
            }
        }
    }

    impl Destination for Fake {
        type Error = &'static str;

        fn check_run(&mut self) -> Result<(), Self::Error> {
            self.checks += 1;
            if self.checks == self.cancel_at {
                return Err("cancelled");
            }
            Ok(())
        }

        fn local<'a>(&'a mut self, _: &'a Item<'_>) -> Result<Local<'a>, Self::Error> {
            Ok(Local::default())
        }

        fn apply(
            &mut self,
            item: &Item<'_>,
            _: Action,
        ) -> Result<Applied<Self::Error>, Self::Error> {
            if self.malformed == Some(item.uid) {
                return Ok(Applied::Invalid("malformed"));
            }
            let page = self.page.as_ref().expect("a fetched page");
            let row = page.rows.iter().find(|(uid, _)| *uid == item.uid);
            let (uid, body) = row.expect("an item of the current page");
            self.events.push(format!("persist {uid} {body}"));
            Ok(Applied::Persisted)
        }

        fn mark_failure(&mut self, uid: &str) -> Result<(), Self::Error> {
            self.events.push(format!("failed {uid}"));
            Ok(())
        }

        fn save_cursor(&mut self, cursor: &str) -> Result<(), Self::Error> {
            self.events.push(format!("save {cursor}"));
            Ok(())
        }

        fn post_process(&mut self) -> Result<(), Self::Error> {
            self.events.push("post".into());
            Ok(())
        }

        fn complete(&mut self, cursor: Option<&str>) -> Result<(), Self::Error> {
            self.events
                .push(format!("complete {}", cursor.unwrap_or("none")));
            Ok(())
        }

        fn clear_failure(&mut self, uid: &str) -> Result<(), Self::Error> {
            self.events.push(format!("clear {uid}"));
            Ok(())
        }
    }

    impl Source for Fake {
        type Page = FakePage;

        fn fetch(&mut self, cursor: Option<&str>) -> Result<Rc<FakePage>, Self::Error> {
            self.events
                .push(format!("fetch {}", cursor.unwrap_or("start")));
            let page = Rc::new(self.pages.pop_front().ok_or("offline")?);
            self.page = Some(Rc::clone(&page));
            Ok(page)
        }
    }

    fn listing(rebuild: bool, failed: &[&str]) -> Listing {
        Listing::new(
            Collection::Calendar,
            Some("old".into()),
            rebuild,
            failed.iter().map(|uid| uid.to_string()).collect(),
        )
    }

    fn page(
        rows: &[(&'static str, &'static str)],
        cursor: Option<&'static str>,
        done: bool,
    ) -> FakePage {
        FakePage {
            rows: rows.to_vec(),
            cursor,
            done,
        }
    }

    #[test]
    fn pages_follow_the_returned_cursor_and_apply_their_own_payload() {
        let mut fake = Fake::new(vec![
            page(&[("a", "one")], Some("mid"), false),
            page(&[("a", "two")], Some("end"), true),
        ]);
        let result = run(listing(false, &[]), Some("new"), &mut fake);
        assert_eq!(result, Ok(Outcome::Complete));
        assert_eq!(
            fake.events,
            [
                "fetch old",
                "persist a one",
                "save mid",
                "fetch mid",
                "persist a two",
                "save end",
                "post",
                "complete end"
            ]
        );
    }

    #[test]
    fn cancellation_stops_at_every_boundary() {
        let all = [
            "fetch old",
            "persist a one",
            "save end",
            "post",
            "complete end",
        ];
        // Before and after the fetch, before the item, before the checkpoint,
        // before finalizing and before certifying.
        for (check, reached) in [(1, 0), (2, 1), (3, 1), (4, 2), (5, 3), (6, 4)] {
            let mut fake = Fake::new(vec![page(&[("a", "one")], Some("end"), true)]);
            fake.cancel_at = check;
            let result = run(listing(false, &[]), Some("new"), &mut fake);
            assert_eq!(result, Err("cancelled"), "check {check}");
            assert_eq!(fake.events, &all[..reached], "check {check}");
        }
    }

    #[test]
    fn cancellation_between_pages_sends_no_further_request() {
        let mut fake = Fake::new(vec![
            page(&[], Some("mid"), false),
            page(&[], Some("end"), true),
        ]);
        // An empty first page checks before and after its fetch and before its checkpoint.
        fake.cancel_at = 4;
        let result = run(listing(false, &[]), Some("new"), &mut fake);
        assert_eq!(result, Err("cancelled"));
        assert_eq!(fake.events, ["fetch old", "save mid"]);
    }

    #[test]
    fn failed_fetch_keeps_the_last_checkpoint_and_does_not_finalize() {
        let mut fake = Fake::new(vec![page(&[("a", "one")], Some("mid"), false)]);
        let result = run(listing(false, &[]), Some("new"), &mut fake);
        assert_eq!(result, Err("offline"));
        assert_eq!(
            fake.events,
            ["fetch old", "persist a one", "save mid", "fetch mid"]
        );
    }

    #[test]
    fn unchanged_token_post_processes_without_a_request_or_certification() {
        let mut fake = Fake::default();
        let result = run(listing(false, &[]), Some("old"), &mut fake);
        assert_eq!(result, Ok(Outcome::Skipped));
        assert_eq!(fake.events, ["post"]);
    }

    #[test]
    fn reaching_the_collection_token_before_a_done_page_does_not_certify() {
        let mut fake = Fake::new(vec![page(&[], Some("new"), false)]);
        let result = run(listing(false, &[]), Some("new"), &mut fake);
        assert_eq!(result, Ok(Outcome::Skipped));
        assert_eq!(fake.events, ["fetch old", "save new", "post"]);
    }

    #[test]
    fn retry_lists_from_the_start_and_saves_its_cursor_last() {
        let mut fake = Fake::new(vec![
            page(&[("a", "one")], Some("old"), false),
            page(&[], Some("end"), true),
        ]);
        let result = run(listing(false, &["a"]), Some("old"), &mut fake);
        assert_eq!(result, Ok(Outcome::Complete));
        assert_eq!(
            fake.events,
            [
                "fetch start",
                "persist a one",
                "fetch old",
                "post",
                "complete end",
                "save end",
                "clear a"
            ]
        );
    }

    #[test]
    fn malformed_item_lets_later_pages_apply_but_blocks_certification() {
        let mut fake = Fake::new(vec![
            page(&[("a", "one")], Some("mid"), false),
            page(&[("b", "two")], Some("end"), true),
        ]);
        fake.malformed = Some("a");
        let result = run(listing(false, &[]), Some("new"), &mut fake);
        assert_eq!(result, Ok(Outcome::Unresolved(1)));
        assert_eq!(
            fake.events,
            ["fetch old", "failed a", "fetch mid", "persist b two"]
        );
    }

    #[test]
    fn stalled_listing_stops_requesting_and_does_not_finalize() {
        for (cursor, saved) in [(None, None), (Some("old"), Some("save old"))] {
            let mut fake = Fake::new(vec![
                page(&[], cursor, false),
                page(&[], Some("end"), true),
            ]);
            let result = run(listing(false, &[]), Some("new"), &mut fake);
            assert_eq!(result, Ok(Outcome::Stalled));
            let expected: Vec<_> = ["fetch old"].into_iter().chain(saved).collect();
            assert_eq!(fake.events, expected);
        }
    }
}
