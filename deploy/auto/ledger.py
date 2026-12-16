"""Read-only handoff from receiver and immutable intent/receipt records."""

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from boundary import require
from policy import REPO


def now():
    return (
        datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    )


class Intake:
    def __init__(self, receiver, watch, since):
        self.db = sqlite3.connect("file:" + str(receiver) + "?mode=ro", uri=True)
        self.watch = sqlite3.connect("file:" + str(watch) + "?mode=ro", uri=True)
        self.since = since

    def candidates(self):
        return self.watch.execute(
            """SELECT issue,created,digest FROM observations
            WHERE created>=? AND outcome='review' ORDER BY created,issue""",
            (self.since,),
        ).fetchall()

    def running(self):
        if Path("/etc/floorp-steward/automatic-stop").exists():
            return False
        return self.db.execute(
            "SELECT repo,installation FROM receiver_identity"
        ).fetchall() == [(REPO, 100000001)] and self.db.execute(
            "SELECT mode FROM settings WHERE id=1"
        ).fetchone() == ("running",)

    def live(self, ticket):
        issue, created, _digest = ticket
        require(self.running() and created >= self.since, "stopped")
        row = self.watch.execute(
            """SELECT received FROM observations WHERE issue=? AND created=?
            AND digest=? AND outcome='review'""",
            ticket,
        ).fetchone()
        require(
            row
            and self.db.execute(
                """SELECT r.digest FROM github_first_openings g
            JOIN deliveries d ON d.issue=g.issue JOIN webhook_receipts r ON r.delivery=d.id
            WHERE g.issue=? AND g.revision=1 AND g.action='opened' AND g.state='open'
            AND g.pending=1 AND g.tracked=1 AND g.assigned=0 AND g.updatedAt=?
            AND length(r.digest)=64 AND NOT EXISTS(SELECT 1 FROM jobs WHERE issue=g.issue)""",
                (issue, created),
            ).fetchall()
            == [row],
            "superseded",
        )


class Ledger:
    def __init__(self, path):
        self.db = sqlite3.connect(path, isolation_level=None)
        self.db.executescript("""
          PRAGMA synchronous=FULL;
          CREATE TABLE IF NOT EXISTS cases(issue INTEGER PRIMARY KEY,created TEXT,digest TEXT,
            status TEXT, updated TEXT);
          CREATE TABLE IF NOT EXISTS events(issue INTEGER,stage TEXT,started TEXT,receipt TEXT,
            PRIMARY KEY(issue,stage));
          CREATE TABLE IF NOT EXISTS fingerprints(fingerprint TEXT PRIMARY KEY,issue INTEGER);
          UPDATE cases SET status='interrupted' WHERE status='working';
        """)

    def take(self, ticket):
        return (
            self.db.execute(
                "INSERT OR IGNORE INTO cases VALUES(?,?,?,'working',?)",
                (*ticket, now()),
            ).rowcount
            == 1
        )

    def resume_comparison(self, ticket):
        return (
            self.db.execute(
                """UPDATE cases SET status='working',updated=?
            WHERE issue=? AND created=? AND digest=? AND status='held:publication:path'
              AND NOT EXISTS (SELECT 1 FROM events WHERE issue=cases.issue AND stage IN
                 ('branch','draft','verified_draft','discord','comment','resume_compare'))
              AND (SELECT count(*) FROM events WHERE issue=cases.issue AND receipt IS NOT NULL
                 AND stage IN ('base','jira','wiki','target','baseline','implementation','local_qa',
                               'independent_review','tree','commit'))=10
        """,
                (now(), *ticket),
            ).rowcount
            == 1
        )

    def corroborate(self, ticket):
        # Only a completed classification hold, never a timeout, human or security hold,
        # interrupted write, or an attempt with any external delivery.
        return (
            self.db.execute(
                """UPDATE cases SET status='working',updated=?
            WHERE issue=? AND created=? AND digest=? AND status IN
            ('held:triage:review_hold','held:triage:hold_evidence','held:triage:hold_unclear')
            AND NOT EXISTS (SELECT 1 FROM events WHERE issue=cases.issue AND stage NOT IN ('triage','base'))
            AND EXISTS (SELECT 1 FROM events WHERE issue=cases.issue AND stage='triage')
            AND EXISTS (SELECT 1 FROM events WHERE issue=cases.issue AND stage='base' AND receipt IS NOT NULL)
            """,
                (now(), *ticket),
            ).rowcount
            == 1
        )

    def status(self, i, value):
        self.db.execute(
            "UPDATE cases SET status=?,updated=? WHERE issue=?", (value, now(), i)
        )

    def unique(self, i, fingerprint):
        require(
            self.db.execute(
                "INSERT OR IGNORE INTO fingerprints VALUES(?,?)", (fingerprint, i)
            ).rowcount
            == 1,
            "duplicate",
        )

    def begin(self, i, name):
        require(
            self.db.execute(
                "INSERT OR IGNORE INTO events VALUES(?,?,?,NULL)", (i, name, now())
            ).rowcount
            == 1,
            "reconcile",
        )

    def save(self, i, name, receipt):
        require(
            self.db.execute(
                "UPDATE events SET receipt=? WHERE issue=? AND stage=? AND receipt IS NULL",
                (json.dumps(receipt, allow_nan=False), i, name),
            ).rowcount
            == 1,
            "reconcile",
        )

    def record(self, i, name, receipt):
        self.begin(i, name)
        self.save(i, name, receipt)

    def read(self, i, name):
        row = self.db.execute(
            "SELECT receipt FROM events WHERE issue=? AND stage=?", (i, name)
        ).fetchone()
        return json.loads(row[0]) if row and row[0] else None
