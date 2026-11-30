"""Exercise the field-device schema in a real, in-memory SQLite database."""
from pathlib import Path
import sqlite3
import unittest


class FieldCache(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        schema = Path(__file__).resolve().parents[2] / "architecture/mobile/cache.sql"
        self.db.executescript(schema.read_text())

    def test_quota_keeps_pending_photos_across_failed_upload(self):
        self.db.execute("INSERT INTO local_media VALUES (?, ?, ?, 'draft', NULL, ?)",
                        ("a" * 64, 500_000_000, "file:///private/a", "2026-03-01T09:00:00Z"))
        self.db.execute(
            """INSERT INTO sync_queue(operation_id, kind, payload, media_sha256, local_sequence,
               state, attempts, queued_at) VALUES ('upload', 'attach_media', '{}', ?, 1, 'failed', 1, '2026-03-01T09:01:00Z')""",
            ("a" * 64,))
        with self.assertRaisesRegex(sqlite3.IntegrityError, "cache limit"):
            self.db.execute("INSERT INTO local_media VALUES (?, 1, ?, 'draft', NULL, ?)",
                            ("b" * 64, "file:///private/b", "2026-03-01T09:02:00Z"))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("DELETE FROM local_media")
        self.assertEqual(self.db.execute("SELECT SUM(byte_length) FROM local_media").fetchone()[0], 500_000_000)

    def test_queue_orders_dependencies_and_limits_offline_actions(self):
        for sequence, (name, kind) in enumerate([("n", "add_note"), ("p", "attach_media"), ("c", "complete_visit")], 1):
            self.db.execute(
                """INSERT INTO sync_queue(operation_id, kind, payload, local_sequence, state, queued_at)
                   VALUES (?, ?, '{}', ?, 'pending', '2026-03-01T09:00:00Z')""", (name, kind, sequence))
        self.db.executemany("INSERT INTO sync_dependencies VALUES (?,?)", [("p", "n"), ("c", "p")])
        with self.assertRaisesRegex(sqlite3.IntegrityError, "precede"):
            self.db.execute("INSERT INTO sync_dependencies VALUES ('n','c')")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE sync_queue SET kind='charge_card' WHERE operation_id='c'")
        eligible = """
            SELECT q.operation_id FROM sync_queue q WHERE q.state='pending' AND NOT EXISTS (
                SELECT 1 FROM sync_dependencies d JOIN sync_queue parent ON parent.operation_id=d.depends_on
                WHERE d.operation_id=q.operation_id AND parent.state<>'acknowledged') ORDER BY q.local_sequence
        """
        self.assertEqual(self.db.execute(eligible).fetchall(), [("n",)])
        self.db.execute("UPDATE sync_queue SET state='acknowledged' WHERE operation_id='n'")
        self.assertEqual(self.db.execute(eligible).fetchall(), [("p",)])
