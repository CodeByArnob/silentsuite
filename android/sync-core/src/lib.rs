//! Remote item listing policy for Android's SyncManager. One listing per collection
//! and run, after local uploads. No SDK, provider or persistent state lives here.

#![forbid(unsafe_code)]

use std::collections::HashSet;

const MAX_ITEM_PAGES: usize = 20_000;

pub struct Item<'a> {
    pub uid: &'a str,
    pub etag: &'a str,
    pub deleted: bool,
}

#[derive(Clone, Copy)]
pub enum Collection {
    Calendar,
    Tasks,
    AddressBook { writable: bool },
}

#[derive(Default)]
pub struct Local<'a> {
    /// Accepted upload for this UID, only while its snapshot still reports pending.
    pub pending_upload_etag: Option<&'a str>,
    /// Includes pending deletions and edits to recurring exceptions.
    pub pending: bool,
    /// Set only for a local contact, never a group or the cached server copy.
    pub contact_etag: Option<&'a str>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    /// Apply a live item or tombstone. Reuse still requires the provider's own
    /// checks (matching revision, birthday mode, pending labels, etc.).
    Apply { may_reuse: bool },
    /// Keep the provider edit. Contacts still need decoding, category projection
    /// and group membership staging before the cache can be updated.
    KeepEdit,
}

pub enum Applied {
    /// Provider work and persistItem (including its equal-etag check) succeeded.
    Persisted,
    /// Invalid item or oversized provider row, already durably marked failed.
    /// Only calendar and address book adapters may return this.
    MarkedFailed,
}

/// All errors, including cancellation, abort the run. Check cancellation before
/// each item and before committing. Never translate storage errors into bad rows.
pub trait Destination {
    type Error;

    fn check_run(&mut self) -> Result<(), Self::Error>;
    fn local(&mut self, item: &Item<'_>) -> Result<Local<'_>, Self::Error>;
    fn apply(&mut self, item: &Item<'_>, action: Action) -> Result<Applied, Self::Error>;
    fn save_cursor(&mut self, cursor: &str) -> Result<(), Self::Error>;
    /// Run postProcess, check cancellation and certify the destination via
    /// onListingCompleted. Called only for a fully resolved done page.
    fn complete(&mut self, cursor: Option<&str>) -> Result<(), Self::Error>;
    fn clear_failure(&mut self, uid: &str) -> Result<(), Self::Error>;
}

pub struct Listing {
    collection: Collection,
    rebuild: bool,
    blocked: HashSet<String>,
    unresolved: HashSet<String>,
    cursor: Option<String>,
    seen: HashSet<String>,
    pages: usize,
}

#[must_use]
pub enum Progress {
    More(Listing),
    Complete,
    Unresolved,
    Stalled,
}

impl Listing {
    /// Supply the failed UID set read at run start (empty for tasks).
    pub fn new(
        collection: Collection,
        shared: Option<String>,
        rebuild: bool,
        blocked: HashSet<String>,
    ) -> Self {
        let cursor = if rebuild || !blocked.is_empty() {
            None
        } else {
            shared
        };
        Self {
            collection,
            rebuild,
            unresolved: blocked.clone(),
            blocked,
            seen: cursor.iter().cloned().collect(),
            cursor,
            pages: 0,
        }
    }

    fn replaying(&self) -> bool {
        self.rebuild || !self.blocked.is_empty()
    }

    /// Check before each fetch. A skipped fetch cannot certify a listing.
    pub fn should_fetch(&self, remote_ctag: Option<&str>) -> bool {
        self.replaying() || self.cursor() != remote_ctag
    }

    pub fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref()
    }

    // None skips both provider and cache, preserving the upload base and any failure.
    fn action(&self, item: &Item<'_>, local: Local<'_>) -> Option<Action> {
        let blocked = self.blocked.contains(item.uid);
        if local.pending_upload_etag == Some(item.etag) || (blocked && local.pending) {
            return None;
        }
        let protect = match self.collection {
            Collection::AddressBook { writable } => {
                writable
                    && (self.replaying()
                        || (!item.deleted && local.contact_etag == Some(item.etag)))
            }
            Collection::Calendar | Collection::Tasks => self.replaying(),
        };
        if local.pending && protect {
            // A live revision becomes the next upload base. A deletion must never replace it.
            return (!item.deleted).then_some(Action::KeepEdit);
        }
        Some(Action::Apply {
            may_reuse: !self.blocked.is_empty() && !self.rebuild && !blocked && !item.deleted,
        })
    }

    /// Consumes the current request. On error restart from durable state.
    pub fn apply_page<D: Destination>(
        mut self,
        items: &[Item<'_>],
        cursor: Option<&str>,
        done: bool,
        dest: &mut D,
    ) -> Result<Progress, D::Error> {
        for item in items {
            dest.check_run()?;
            if let Some(action) = self.action(item, dest.local(item)?) {
                match dest.apply(item, action)? {
                    Applied::Persisted => {
                        self.unresolved.remove(item.uid);
                    }
                    Applied::MarkedFailed => {
                        self.unresolved.insert(item.uid.to_owned());
                    }
                }
            }
        }

        dest.check_run()?;
        let retrying = !self.blocked.is_empty();
        // SyncManager checkpoints applied pages before PagedListingGuard, even
        // during a rebuild. A retry must retain its old cursor until certification.
        if !retrying && self.unresolved.is_empty() {
            if let Some(token) = cursor {
                dest.save_cursor(token)?;
            }
        }
        self.pages += 1;
        if !done {
            let Some(token) = cursor else {
                return Ok(Progress::Stalled);
            };
            if self.pages >= MAX_ITEM_PAGES || !self.seen.insert(token.to_owned()) {
                return Ok(Progress::Stalled);
            }
            self.cursor = Some(token.to_owned());
            return Ok(Progress::More(self));
        }

        dest.check_run()?;
        if !self.unresolved.is_empty() {
            for uid in self.blocked.difference(&self.unresolved) {
                dest.clear_failure(uid)?;
            }
            return Ok(Progress::Unresolved);
        }
        dest.complete(cursor)?;
        if retrying {
            if let Some(token) = cursor {
                dest.save_cursor(token)?;
            }
            for uid in &self.blocked {
                dest.clear_failure(uid)?;
            }
        }
        Ok(Progress::Complete)
    }
}

#[cfg(test)]
mod tests;
