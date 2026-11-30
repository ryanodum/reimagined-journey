"""Blueprint specification tests for the commercial decision table, independent of service implementations."""

import json
import unittest
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FEATURES = json.loads((ROOT / "architecture/entitlements.json").read_text())["features"]


def granted(feature_id, *facts):
    present = set(facts)
    rule = FEATURES[feature_id]
    return all(required in present for required in rule["requiresAll"]) and any(
        all(required in present for required in clause) for clause in rule["anyTenancyOffer"]
    )


@dataclass(frozen=True)
class AccountFixture:
    plan: str = "Core"
    paid: bool = True
    country: str = "US"
    channel: str = "direct"
    addons: tuple = ()
    active_trial: bool = False
    custom_base: str = ""
    custom_signed: bool = False
    franchise_contract: bool = False
    central_contract: bool = False

    def commercial_facts(self):
        facts = set()
        tier = self.plan
        if tier == "Custom":
            if not self.custom_signed:
                return facts
            tier = self.custom_base
        if not self.paid:
            if not self.active_trial:
                return facts
            tier = "Grow"
        if tier not in ("Core", "Connect", "Grow", "Plus"):
            return facts
        in_suite_region = self.country in {"US", "CA", "GB"}
        facts.add("plan.active")
        if tier in {"Connect", "Grow", "Plus"}:
            facts.add("plan.connect_or_above")
        if tier in {"Grow", "Plus"}:
            facts.add("plan.grow_or_above")
        if tier == "Plus":
            facts.add("plan.plus")
        for name, countries in {
            "us": {"US"}, "us_ca": {"US", "CA"}, "us_ca_gb": {"US", "CA", "GB"},
            "us_ca_gb_au": {"US", "CA", "GB", "AU"},
            "us_ca_gb_au_nz": {"US", "CA", "GB", "AU", "NZ"}
        }.items():
            if self.country in countries:
                facts.add("region." + name)
        if self.paid:
            facts.add("subscription.paid")
            if tier == "Plus" or "sales_pipeline" in self.addons:
                facts.add("offer.sales_pipeline")
            for offer in ("marketing_suite", "receptionist"):
                if in_suite_region and (tier == "Plus" or offer in self.addons):
                    facts.add("offer." + offer)
            if self.channel == "direct" and self.country == "US" and "bookkeeping" in self.addons:
                facts.add("offer.bookkeeping")
            if self.franchise_contract:
                facts.add("contract.linked_accounts")
            if self.central_contract:
                facts.add("contract.central")
        return facts


def model_decision(surface, account, feature_id, permission, *verified_resource_facts):
    """Each surface calls the same evaluator. The caller supplies the projected RBAC result."""
    if surface not in {"api", "ui", "worker", "ai_tool"} or not permission:
        return False
    return granted(feature_id, *account.commercial_facts(), *verified_resource_facts)


class EntitlementMatrixTest(unittest.TestCase):
    def test_shared_decision_contract_for_all_surfaces(self):
        for surface in ("api", "ui", "worker", "ai_tool"):
            eligible = AccountFixture(addons=("bookkeeping", "marketing_suite", "receptionist"))
            foreign = AccountFixture(country="GB", addons=("bookkeeping",))
            franchise = AccountFixture(channel="franchise", addons=("bookkeeping",))
            distributor = AccountFixture(channel="distribution", addons=("bookkeeping",))
            paid_trial = AccountFixture(paid=False, active_trial=True, addons=("bookkeeping", "marketing_suite"))
            plus = AccountFixture(plan="Custom", custom_base="Plus", custom_signed=True)
            unsigned = AccountFixture(plan="Custom", custom_base="Plus")
            central = AccountFixture(channel="franchise", franchise_contract=True, central_contract=True)
            trial_central = AccountFixture(paid=False, active_trial=True, central_contract=True)
            cases = [
                (eligible, "OPS-SUP10", True, (), True),
                (eligible, "OPS-SUP10", False, (), False),
                (eligible, "BK-01", True, (), True),
                (foreign, "BK-01", True, (), False),
                (franchise, "BK-01", True, (), False),
                (distributor, "BK-01", True, (), False),
                (paid_trial, "FIN-016", True, (), True),
                (paid_trial, "AP-011", True, (), False),
                (paid_trial, "AP-099", True, ("number.human_bound",), False),
                (plus, "OPS-SUP11", True, ("actor.invoice_edit",), True),
                (plus, "BK-01", True, (), False),
                (unsigned, "OPS-SUP11", True, ("actor.invoice_edit",), False),
                (central, "JC-04", True, ("actor.central_role",), True),
                (central, "JC-04", True, (), False),
                (trial_central, "JC-04", True, ("actor.central_role",), False),
                (AccountFixture(plan="Plus", country="AU"), "AP-099", True, ("number.human_bound",), False),
                (AccountFixture(plan="Plus", country="CA"), "AP-114", True, ("connector.gusto",), False),
                (AccountFixture(plan="Grow", country="CA"), "AP-120", True, ("connector.fleetsharp",), True),
            ]
            for account, feature_id, permission, facts, expected in cases:
                with self.subTest(surface=surface, account=account, feature=feature_id, permission=permission):
                    self.assertEqual(model_decision(surface, account, feature_id, permission, *facts), expected)

    def test_all_source_rows_have_nonempty_commercial_clauses(self):
        self.assertEqual(len(FEATURES), 448)
        for feature_id, rule in FEATURES.items():
            with self.subTest(feature_id=feature_id):
                self.assertTrue(rule["anyTenancyOffer"])
                self.assertTrue(all(rule["anyTenancyOffer"]))
                self.assertFalse(granted(feature_id))

    def test_marketing_suite_cross_tier_access(self):
        for feature_id in ["AP-011", "AP-025", "AP-030", "AP-047", "AP-107", "OPS-SUP10"]:
            with self.subTest(feature_id=feature_id):
                self.assertTrue(granted(feature_id, "offer.marketing_suite"))
                self.assertFalse(granted(feature_id, "plan.active"))
        self.assertFalse(granted("OPS-SUP11", "offer.marketing_suite", "actor.invoice_edit"))
        self.assertTrue(granted("OPS-SUP11", "plan.plus", "actor.invoice_edit"))

    def test_free_references_and_google_profile(self):
        for feature_id in ["AP-050", "AP-051", "AP-052", "AP-054", "AP-055", "AP-056", "AP-058"]:
            self.assertTrue(granted(feature_id, "plan.active"))
        self.assertTrue(granted("CC-019", "plan.active", "form.shared"))
        self.assertFalse(granted("AP-026", "plan.active", "form.shared"))

    def test_reviews_in_quotes_require_advanced_customization_and_reviews(self):
        feature_id = "FIN-024"
        facts = {"plan.grow_or_above", "offer.marketing_suite", "connector.google_business_profile"}
        self.assertTrue(granted(feature_id, *facts))
        for fact in facts:
            self.assertFalse(granted(feature_id, *(facts - {fact})))

    def test_us_pipeline_enrichment(self):
        self.assertTrue(granted("AP-059", "offer.sales_pipeline"))
        facts = {"offer.sales_pipeline", "region.us", "property.us"}
        self.assertTrue(granted("OPS020", *facts))
        for fact in facts:
            self.assertFalse(granted("OPS020", *(facts - {fact})))

    def test_agent_only_number(self):
        core_agent = {"plan.active", "offer.receptionist", "subscription.paid", "region.us_ca_gb"}
        self.assertTrue(granted("AP-066", *core_agent))
        self.assertFalse(granted("AP-099", *core_agent))
        self.assertFalse(granted("AP-099", *core_agent, "number.human_bound"))
        self.assertTrue(granted("AP-099", *core_agent, "number.human_bound", "plan.grow_or_above"))

    def test_bookkeeping_and_payroll_independence(self):
        self.assertTrue(granted("OPS096", "offer.bookkeeping"))
        self.assertTrue(granted("EXT-005", "offer.bookkeeping"))
        self.assertTrue(granted("EXT-005", "plan.plus"))
        self.assertFalse(granted("BK-01", "plan.plus"))
        self.assertFalse(granted("OPS088", "offer.bookkeeping"))
        self.assertFalse(granted("OPS099", "offer.bookkeeping"))
        self.assertFalse(granted("FIN-081", "offer.bookkeeping", "region.us_ca", "connector.qbo"))
        self.assertFalse(granted("BK-12", "offer.bookkeeping", "connector.qbo_or_legacy"))

    def test_gusto_overtime_exception(self):
        self.assertTrue(granted("OPS095", "plan.plus"))
        self.assertTrue(granted("OPS095", "plan.connect_or_above", "region.us", "connector.gusto"))
        self.assertFalse(granted("OPS095", "plan.active", "region.us", "connector.gusto"))
        self.assertFalse(granted("OPS095", "plan.connect_or_above", "region.us"))

    def test_ai_actor_and_scope(self):
        self.assertTrue(granted("AP-085", "plan.active"))
        self.assertFalse(granted("AP-081", "plan.plus"))
        self.assertFalse(granted("AP-090", "plan.active", "actor.admin"))
        self.assertTrue(granted("AP-090", "plan.active", "actor.admin", "oauth.mcp_scoped"))

    def test_region_device_and_progress_invoice_locks(self):
        self.assertTrue(granted("FIN-056", "plan.active", "region.us", "processor.active", "processor.ach"))
        self.assertFalse(granted("FIN-056", "plan.active", "processor.active", "processor.ach"))
        self.assertFalse(granted("FIN-060", "plan.active", "processor.online", "invoice.partial_enabled"))
        self.assertFalse(granted("FIN-062", "plan.active", "region.us_ca", "processor.active", "terminal.tap_supported"))


if __name__ == "__main__":
    unittest.main()
