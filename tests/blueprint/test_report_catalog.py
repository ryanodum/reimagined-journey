"""Detect drift in the contracted report inventory and its shared CSV capability."""
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


class ReportCatalog(unittest.TestCase):
    def test_each_builtin_offers_emailed_csv(self):
        catalog = (ROOT / "architecture/platform.md").read_text().split("## Custom reports", 1)[0]
        rows = [line.strip("|").split("|") for line in catalog.splitlines() if line.startswith("| ")]
        self.assertEqual(rows[0][-1].strip(), "Emailed CSV")
        datasets = rows[2:]
        self.assertEqual(len({row[0].strip() for row in datasets}), 25)
        self.assertEqual(len(datasets), 25)
        for key, grain, accounting, delivery in datasets:
            with self.subTest(key=key.strip()):
                self.assertTrue(grain.strip() and accounting.strip())
                self.assertEqual(delivery.strip(), "Yes")
