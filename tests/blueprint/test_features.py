"""One discoverable architecture contract test for each benchmark feature.

These check the referenced data model and feature contract. Runtime acceptance
assertions are deliberately tracked separately from the blueprint test results.
"""
import csv
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MANIFEST = json.loads((ROOT / "parity-manifest.json").read_text())
SQL = "\n".join(p.read_text() for p in sorted((ROOT / "db").glob("*.sql")))
TABLES = set(re.findall(r"\bCREATE\s+TABLE\s+(\w+)\s*\(", SQL, re.I))
ENTITLEMENTS = json.loads((ROOT / "architecture/entitlements.json").read_text())["features"]
DECISIONS = {r["id"]: r for r in json.loads((ROOT / "architecture/resolutions.json").read_text())}
SCENARIOS = {r["id"]: r for r in json.loads((ROOT / "tests/scenarios/acceptance.json").read_text())}
SURFACES = {"web", "mobile", "portal", "central", "sites", "backoffice"}


class FeatureContracts(unittest.TestCase):
    pass


def feature_contract(feature):
    def check(self):
        key = feature["id"]
        self.assertTrue(feature["tables"])
        self.assertTrue(set(feature["tables"]) <= TABLES, f"{key} references absent tables")
        for api in feature["api"]:
            self.assertRegex(api, r"^(Query|Mutation)\.[a-z][a-zA-Z0-9]*$")
        for route in feature["routes"]:
            app, path = route.split(":", 1)
            self.assertIn(app, SURFACES)
            self.assertTrue(path.startswith("/") and " " not in path)
        self.assertRegex(feature["policyRule"], r"^[a-z][a-zA-Z0-9_.]*\.[a-zA-Z0-9_]+$")
        self.assertTrue(ENTITLEMENTS[key]["anyTenancyOffer"])
        self.assertTrue(all(facts for facts in ENTITLEMENTS[key]["anyTenancyOffer"]))
        self.assertIsInstance(ENTITLEMENTS[key]["requiresAll"], list)
        self.assertEqual(feature["tests"]["blueprint"].split("::")[1],
                         "FeatureContracts." + self._testMethodName)
        self.assertGreater(len(feature["tests"]["behaviorSpecification"].split()), 5)
        for identifier in feature["decisions"]:
            self.assertIn(key, DECISIONS[identifier]["featureIds"])
        for identifier in feature["tests"]["acceptanceScenarios"]:
            self.assertIn(key, SCENARIOS[identifier]["featureIds"])
        self.assertTrue(feature["benchmark"]["behavior"] and feature["sourceLocation"]["markdownBehaviorLine"])
        self.assertEqual(set(feature["benchmark"]["tiers"]), {"Core", "Connect", "Grow", "Plus"})
    check.__doc__ = feature["name"]
    return check


for contract in MANIFEST["features"]:
    setattr(FeatureContracts, "test_" + contract["id"].replace("-", "_"), feature_contract(contract))


class CatalogConsistency(unittest.TestCase):
    def test_feature_set_and_test_discovery(self):
        ids = [f["id"] for f in MANIFEST["features"]]
        self.assertEqual(len(set(ids)), 448)
        self.assertEqual(set(ENTITLEMENTS), set(ids))
        self.assertEqual(len(unittest.defaultTestLoader.getTestCaseNames(FeatureContracts)), len(ids))
        self.assertEqual(sum(a["featureCount"] for a in MANIFEST["areas"]), len(ids))
        self.assertEqual(len(MANIFEST["areas"]), 29)
        self.assertEqual(len({f["tests"]["behaviorSpecification"] for f in MANIFEST["features"]}), 448)

    def test_provider_registry_matches_adapter_catalog(self):
        declaration = (ROOT / "architecture/integration-ports.d.ts").read_text()
        registry = re.search(r"^export interface ProviderCapabilities \{(.*?)^\}", declaration, re.M | re.S)
        self.assertIsNotNone(registry)
        typed_providers = re.findall(r"^  '([^']+)':", registry.group(1), re.M)
        with (ROOT / "architecture/adapters.tsv").open() as stream:
            catalog = list(csv.DictReader(stream, delimiter="\t"))
        self.assertCountEqual(typed_providers, [row["provider"] for row in catalog])
        self.assertEqual(len(set(typed_providers)), len(typed_providers))
        self.assertTrue(all(row["production_transport"] and row["simulator_contract"] for row in catalog))

    def test_event_contracts(self):
        with (ROOT / "architecture/events.tsv").open() as stream:
            events = list(csv.DictReader(stream, delimiter="\t"))
        self.assertEqual(len({row["topic"] for row in events}), len(events))
        for event in events:
            fields = dict(f.split(":") for f in event["payload"].split(","))
            for field in event["replayKey"].split("+"):
                self.assertIn(field, fields, event["topic"])
            self.assertTrue(event["consumers"] and event["producer"])
            self.assertTrue(all(t.rstrip("?") in {"uuid","date","instant","int","string","boolean","currency"}
                                for t in fields.values()))

    def test_acceptance_oracles(self):
        self.assertEqual(len(DECISIONS), 53)
        self.assertEqual(len(SCENARIOS), 12)
        self.assertTrue(all(row["given"] and len(row["expect"]) >= 3 for row in SCENARIOS.values()))
        self.assertEqual({app for app in SURFACES},
                         {r.split(":", 1)[0] for f in MANIFEST["features"] for r in f["routes"]})
