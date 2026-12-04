import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from tools.build_manifest import publish_manifest


class ManifestPublication(unittest.TestCase):
    def test_cold_import_opened_before_rebuild_keeps_its_complete_generation(self):
        with TemporaryDirectory() as root:
            output = Path(root, "parity-manifest.json")
            output.write_text('{"version": 1}')
            with output.open() as reader:
                publish_manifest(output, '{"version": 2}')
                self.assertEqual(json.load(reader), {"version": 1})
            self.assertEqual(json.loads(output.read_text()), {"version": 2})
            self.assertEqual(list(output.parent.iterdir()), [output])
