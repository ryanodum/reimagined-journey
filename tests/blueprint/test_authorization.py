"""Verify authorization specifications and their database seed rows; services are tested separately."""

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEC = json.loads((ROOT / "architecture/authorization.json").read_text())
BINDINGS = SPEC["bindings"]
FEATURES = {row["id"]: row for row in json.loads((ROOT / "parity-manifest.json").read_text())["features"]}
SEEDS = (ROOT / "db/01-authorization.sql").read_text()
ROLE_SEEDS = "\n".join(match.group(1) for path in sorted((ROOT / "db").glob("*.sql"))
                       for match in re.finditer(r"INSERT\s+INTO\s+role_capabilities\s*\([^)]*\)\s*VALUES(.*?);",
                                                path.read_text(), re.I | re.S))
ROLE_GRANTS = {
    (role, resource, action): scope
    for role, resource, action, scope in re.findall(
        r"\('([a-z_]+)','([a-z_]+)','([a-z_]+)','([a-z_]+)'\)", ROLE_SEEDS
    )
}
# Runtime increments may add service principals after the original authorization seed.
SERVICE_SEEDS = "\n".join(match.group(1) for path in (ROOT / "db").glob("*.sql")
                          for match in re.finditer(r"INSERT INTO principal_capabilities[^;]*?VALUES(.*?);", path.read_text(), re.S | re.I))
SERVICE_GRANTS = set(re.findall(r"\('([a-z_]+)','([a-z_]+)','([a-z_]+)'\)", SERVICE_SEEDS, re.M))


def member_allowed(feature_id, role, surface="api", *, toggles=(), satisfied=(), in_scope=True, entitled=True):
    """Specification evaluator. Facts represent verified guard outputs at the authorization boundary."""
    feature = BINDINGS[feature_id]
    principal = "member_voice" if surface == "ai_tool" else "member"
    path = next((p for p in feature["paths"] if p["principal"] == principal and surface in p["surfaces"]), None)
    if not path or role not in path["roleCeiling"] or not in_scope or not entitled:
        return False
    if not (set(feature["guards"]) | set(path["guards"])).issubset(satisfied):
        return False
    target = (feature["resource"], feature["action"])
    if (role, *target) not in ROLE_GRANTS and target not in toggles:
        return False
    for grant in feature["additionalGrants"]:
        if "member_below_admin" in grant["for"] and role in ("owner", "admin"):
            continue
        key = (role, grant["resource"], grant["action"])
        # The 00-core base preset additionally gives owners and admins all operational CRUD.
        if key not in ROLE_GRANTS and key[1:] not in toggles:
            return False
        if grant["scope"] == "all" and key in ROLE_GRANTS and ROLE_GRANTS[key] != "all":
            return False
    return True


def facts_for(feature_id):
    feature = BINDINGS[feature_id]
    return set(feature["guards"]).union(*(p["guards"] for p in feature["paths"]))


class AuthorizationBindingTest(unittest.TestCase):
    def test_complete_exact_feature_and_rule_binding(self):
        self.assertEqual(set(BINDINGS), set(FEATURES))
        self.assertEqual(len(BINDINGS), 448)
        for feature_id, b in BINDINGS.items():
            with self.subTest(feature=feature_id):
                self.assertEqual(b["rule"], FEATURES[feature_id]["policyRule"])
                self.assertIn(b["scopeClass"], SPEC["scopeClasses"])
                self.assertTrue(b["guards"] and b["paths"])
                self.assertTrue(set(b["guards"]) <= set(SPEC["guards"]))
                self.assertEqual(len(b["paths"]), len({p["principal"] for p in b["paths"]}))
                for path in b["paths"]:
                    self.assertIn(path["projection"], SPEC["projections"])
                    self.assertTrue(set(path["guards"]) <= set(SPEC["guards"]))
                    self.assertTrue(path["surfaces"])
                    self.assertTrue(set(path["surfaces"]) <= {"api", "ui", "worker", "ai_tool"})

    def test_all_paths_match_a_seeded_subject_resource_and_action(self):
        for feature_id, binding in BINDINGS.items():
            resource, action = binding["resource"], binding["action"]
            for path in binding["paths"]:
                with self.subTest(feature=feature_id, principal=path["principal"]):
                    if path["principal"] in ("member", "member_voice"):
                        self.assertTrue(any((role, resource, action) in ROLE_GRANTS for role in path["roleCeiling"]))
                    else:
                        self.assertIn((path["principal"], resource, action), SERVICE_GRANTS)

    def test_field_and_admin_have_different_ceilings_on_same_surface(self):
        for surface in ("api", "ui"):
            for feature_id in ("OPS122", "OPS123", "OPS103", "FIN-019"):
                binding = BINDINGS[feature_id]
                toggle = (binding["resource"], binding["action"])
                self.assertFalse(member_allowed(feature_id, "field_crew", surface, toggles={toggle},
                                                satisfied=facts_for(feature_id)))
                self.assertTrue(member_allowed(feature_id, "admin", surface, satisfied=facts_for(feature_id)))
            self.assertTrue(member_allowed("OPS037", "field_crew", surface, satisfied=facts_for("OPS037")))
            self.assertFalse(member_allowed("OPS037", "field_crew", surface, in_scope=False, satisfied=facts_for("OPS037")))
        self.assertEqual(ROLE_GRANTS["field_crew", "schedule", "read"], "assigned")

    def test_user_grant_or_manager_default_cannot_bypass_projections(self):
        cases = ("FIN-019", "OPS101", "FIN-026", "OPS-SUP09")
        for feature_id in cases:
            b = BINDINGS[feature_id]
            self.assertTrue("price.protected" in b["guards"] or "margin.protected" in b["guards"])
            self.assertIn("projection.apply", b["guards"])
        self.assertNotIn(("field_crew", "margin", "read"), ROLE_GRANTS)
        self.assertIn("internal costs", SPEC["projections"]["staff"])
        self.assertIn("margins", SPEC["projections"]["portal"])

    def test_pipeline_requires_all_prerequisites(self):
        feature = BINDINGS["AP-059"]
        required = {(g["resource"], g["action"]) for g in feature["additionalGrants"]
                    if g["for"] == ["member_below_admin"] and g["scope"] == "all"}
        self.assertEqual(required, {
            ("requests", "read"), ("requests", "create"), ("requests", "edit"),
            ("quotes", "read"), ("quotes", "create"), ("quotes", "edit"),
            ("schedule", "edit"), ("pricing", "read"), ("reports", "read")
        })

    def test_customer_write_and_preview_policies_are_disjoint(self):
        for feature_id in ("CC-004", "CC-006", "FIN-009", "FIN-051"):
            paths = {p["principal"]: p for p in BINDINGS[feature_id]["paths"]}
            self.assertIn("portal.writable", paths["portal_customer"]["guards"])
            self.assertNotIn("portal_preview", paths)
        for feature in BINDINGS.values():
            for p in feature["paths"]:
                if p["principal"] == "portal_preview":
                    self.assertIn("preview.read_only", p["guards"])
                    self.assertEqual(p["projection"], "portal")

    def test_nonmember_roles_cannot_use_member_grants(self):
        for feature_id in ("BK-04", "AP-066", "AP-088", "JC-13", "AP-147"):
            self.assertFalse(member_allowed(feature_id, "owner", satisfied=facts_for(feature_id)))
        mcp = {fid for fid, b in BINDINGS.items() if any(p["principal"] == "mcp_application" for p in b["paths"])}
        self.assertEqual(mcp, {"AP-088", "AP-089", "AP-090"})
        self.assertFalse(member_allowed("OPS122", "owner", "ai_tool", satisfied=facts_for("OPS122")))
        self.assertFalse(member_allowed("AP-083", "field_crew", "ai_tool", satisfied=facts_for("AP-083")))

    def test_workers_and_support_stay_scoped(self):
        for f in BINDINGS.values():
            for p in f["paths"]:
                if p["principal"] == "worker":
                    self.assertIn("worker.lineage", p["guards"])
                    self.assertEqual(p["surfaces"], ["worker"])
                if p["principal"] == "support_operator" and f["rule"] != "support.standard.read":
                    self.assertIn("operator.case", p["guards"])


if __name__ == "__main__":
    unittest.main()
