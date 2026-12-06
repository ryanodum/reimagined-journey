"""Reconcile source evidence with design contracts. Run from any working directory."""
import argparse
import csv
import hashlib
import json
import re
from pathlib import Path
from tempfile import NamedTemporaryFile

from openpyxl import load_workbook

ROOT = Path(__file__).resolve().parents[1]
ARCH = ROOT / "architecture"
SOURCE = ARCH / "sources"
ID = r"(?:OPS(?:-SUP)?|CC-|FIN-|AP-|EXT-|BK-|FR-|JC-|GAP-)\d+"
FAMILIES = [("OPS", 3, 127), ("OPS-SUP", 2, 12), ("CC-", 3, 19),
            ("FIN-", 3, 90), ("AP-", 3, 152), ("EXT-", 3, 11),
            ("BK-", 2, 12), ("FR-", 2, 4), ("JC-", 2, 14), ("GAP-", 3, 7)]
EXPECTED = {f"{prefix}{i:0{width}}" for prefix, width, end in FAMILIES for i in range(1, end + 1)}
HEADERS = ["id", "tables", "api", "routes", "rule", "acceptance"]
PLAN_NAMES = ["Core", "Connect", "Grow", "Plus"]


def require(condition, explanation):
    if not condition:
        raise ValueError(explanation)


def keyed_add(index, key, value, origin):
    require(key not in index, f"Duplicate {key} in {origin}")
    index[key] = value


def read_sources():
    md = SOURCE / "Jobber_Feature_Inventory.md"
    xlsx = SOURCE / "Jobber_Feature_Benchmark.xlsx"
    book = load_workbook(xlsx, read_only=True, data_only=True)
    areas, source_rows, descriptions = {}, {}, {}
    area = None
    markdown_lines = md.read_text().splitlines()
    for line_no, line in enumerate(markdown_lines, 1):
        section = re.fullmatch(r"### (\d{2})\. (.+)", line)
        if section:
            area = section[2]
            keyed_add(areas, area, section[1], md.name)
        row = re.fullmatch(rf"\| ({ID}) \| (.*) \|", line)
        if row:
            keyed_add(source_rows, row[1], (area, line_no, row[2].split(" | ")), md.name)
        description = re.match(rf"^\*\*({ID}) — ", line)
        if description:
            keyed_add(descriptions, description[1], line_no, md.name)
    require(set(source_rows) == set(descriptions) == EXPECTED, "Markdown feature set differs from requested IDs")
    features = {}
    for row_no, row in enumerate(book["Feature inventory"].values, 1):
        feature_id = row[0]
        if feature_id not in EXPECTED:
            require(not isinstance(feature_id, str) or not re.fullmatch(ID, feature_id), f"Unexpected id {feature_id}")
            continue
        area, md_line, cells = source_rows[feature_id]
        require(row[1] == area and cells == [row[2], *row[4:8]], f"Source disagreement at {feature_id}")
        detail = markdown_lines[descriptions[feature_id] - 1]
        evidence = [*row[8:12], row[3], *(row[15] or "").splitlines()]
        require(all(value in detail for value in evidence if value), f"Detail/source disagreement at {feature_id}")
        keyed_add(features, feature_id, {
            "id": feature_id, "area": areas[area], "name": row[2],
            "benchmark": {"delivery": row[3], "tiers": dict(zip(PLAN_NAMES, row[4:8])),
                          "behavior": row[8], "prerequisite": row[9], "limits": row[10],
                          "evidenceBasis": row[11], "sources": (row[15] or "").splitlines()},
            "sourceLocation": {"worksheet": "Feature inventory", "row": row_no,
                               "markdownTableLine": md_line, "markdownBehaviorLine": descriptions[feature_id]}
        }, xlsx.name)
    questions = {}
    for row_no, row in enumerate(book["Verification queue"].values, 1):
        if isinstance(row[0], str) and re.fullmatch(r"V-\d{3}", row[0]):
            keyed_add(questions, row[0], (row_no, row[1]), xlsx.name)
    md_questions = {line.split(" | ")[0][2:]: line.split(" | ")[1] for line in markdown_lines
                    if re.match(r"^\| V-\d{3} \| ", line)}
    require(md_questions == {key: value[1] for key, value in questions.items()}, "Verification registers disagree")
    book.close()
    require(set(features) == EXPECTED and len(areas) == 29, "Workbook coverage differs from requested range")
    for prefix, width, end in FAMILIES:
        require(sum(bool(re.fullmatch(re.escape(prefix) + rf"\d{{{width}}}", key)) for key in features) == end,
                f"Incorrect {prefix} count")
    documents = [{"path": str(path.relative_to(ROOT)), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
                 for path in (md, xlsx)]
    return features, areas, questions, documents


def mappings():
    mapped = {}
    for path in sorted((ARCH / "mappings").glob("*.tsv")):
        with path.open(newline="") as stream:
            reader = csv.DictReader(stream, delimiter="\t")
            require(reader.fieldnames == HEADERS, f"{path} has incorrect header {reader.fieldnames}")
            for num, row in enumerate(reader, 2):
                require(None not in row and all(row.values()), f"{path}:{num} incomplete row")
                row = {key: value.strip() for key, value in row.items()}
                keyed_add(mapped, row["id"], row, path.name)
    require(set(mapped) == EXPECTED,
            f"Missing mappings {sorted(EXPECTED-set(mapped))}; unexpected {sorted(set(mapped)-EXPECTED)}")
    return mapped


def assemble():
    features, areas, questions, sources = read_sources()
    mapped = mappings()
    authorization = json.loads((ARCH / "authorization.json").read_text())["bindings"]
    require(set(authorization) == EXPECTED, "RBAC bindings differ from source feature set")
    decisions = json.loads((ARCH / "resolutions.json").read_text())
    scenarios = json.loads((ROOT / "tests/scenarios/acceptance.json").read_text())
    require({d["id"] for d in decisions} == set(questions) and len(decisions) == 53, "Resolution coverage")
    require(all(d["decision"] and d["featureIds"] and set(d["featureIds"]) <= EXPECTED for d in decisions),
            "Missing decision or invalid resolution links")
    require([s["id"] for s in scenarios] == [f"E2E-{i:02}" for i in range(1, 13)], "Scenario coverage")
    require(all(set(s["featureIds"]) <= EXPECTED and s["steps"] and s["expect"] for s in scenarios), "Invalid scenario")
    scenario_tests = {s["id"]: s["runtime"] for s in scenarios if "runtime" in s}
    for key, test in scenario_tests.items():
        require((ROOT / test["entryPoint"]).is_file() and test["runner"] and test["boundary"],
                f"Missing executable scenario evidence for {key}")
        if "browserRegression" in test:
            require((ROOT / test["browserRegression"]).is_file(), f"Missing browser regression for {key}")
    runtime = json.loads((ARCH / "runtime-evidence.json").read_text())
    require(set(runtime) <= EXPECTED, "Unknown feature in runtime evidence")
    for key, proof in runtime.items():
        require(all(proof.get(field) for field in ("verified", "entryPoints", "code", "tests")),
                f"{key} needs a behavior, an entry point, an implementation file and a test")
        for path in proof["code"] + proof["tests"]:
            require((ROOT / path).is_file(), f"{key} references absent evidence file {path}")
        for claim in proof.get("assertions", []) + proof.get("surfaces", []):
            if isinstance(claim, dict) and "test" in claim:
                require(claim["test"] in proof["tests"], f"{key} cites unregistered test {claim['test']}")
    for key, feature in features.items():
        row = mapped[key]
        feature.update({
            "tables": [name.strip() for name in row["tables"].split(",")],
            "api": [name.strip() for name in row["api"].split(",")],
            "routes": [route.strip() for route in row["routes"].split(",")],
            "policyRule": row["rule"],
            "entitlementRef": f"architecture/entitlements.json#/features/{key}",
            "authorizationRef": f"architecture/authorization.json#/bindings/{key}",
            "tests": {"blueprint": f"tests/blueprint/test_features.py::FeatureContracts.test_{key.replace('-', '_')}",
                      "behaviorSpecification": row["acceptance"],
                      "acceptanceScenarios": [s["id"] for s in scenarios if key in s["featureIds"]]},
            "decisions": [d["id"] for d in decisions if key in d["featureIds"]],
            "coverage": "specified",
            **({"verifiedRuntimeSubset": runtime[key]} if key in runtime else {})
        })
    return {"schemaVersion": 1, "benchmarkDate": "2026-11-29", "stage": "implementation" if runtime else "architecture",
            "sources": sources, "featureCount": len(features),
            "mappingGuide": {
                "tables": "Database relations associated with the feature in the schema blueprint.",
                "api": "API operations named in the design contract. The shipped implementation can use a different resolver or HTTP endpoint.",
                "routes": "Web, portal or mobile destinations in the design contract. The running application can expose the workflow on a shared screen.",
                "tests": "Blueprint check, intended behavior and associated benchmark scenario IDs.",
                "coverage": "The value specified records a reconciled design contract.",
                "verifiedRuntimeSubset.verified": "The portion of the benchmark exercised by the cited tests.",
                "verifiedRuntimeSubset.entryPoints": "Implemented operations used to exercise that portion.",
                "verifiedRuntimeSubset.tests": "Test files that exercise the recorded behavior.",
                "verifiedRuntimeSubset.surfaces": "When supplied, each record identifies the tested screen, its test file and the interaction observed."
            },
            "executableScenarios": scenario_tests,
            "runtimeSummary": {"featuresWithTestedBehavior": len(runtime),
                               "featuresWithDesignOnly": len(features) - len(runtime),
                               "registeredAcceptanceScenarios": len(scenario_tests)},
            "contracts": {"schema": "db", "erd": "architecture/relations.mmd",
                          "policy": "architecture/policy.md", "authorization": "architecture/authorization.json",
                          "entitlements": "architecture/entitlements.json",
                          "events": "architecture/events.tsv", "adapters": "architecture/adapters.tsv",
                          "adapterTypes": "architecture/integration-ports.d.ts", "simulatorSchema": "infra/simulator/schema.sql",
                          "api": "architecture/transports.md",
                          "decisions": "architecture/resolutions.json", "scenarios": "tests/scenarios/acceptance.json"},
            "areas": [{"id": code, "name": name, "featureCount": sum(f["area"] == code for f in features.values()),
                       "featuresWithTestedBehavior": sum(features[k]["area"] == code for k in runtime)}
                      for name, code in areas.items()],
            "features": list(features.values()),
            **({"unifiedParity": json.loads((ARCH / "unified-parity.json").read_text(encoding="utf-8"))}
               if (ARCH / "unified-parity.json").is_file() else {})}


def publish_manifest(destination, serialized):
    # Cold API and worker imports may open the manifest while a build is running.
    candidate = NamedTemporaryFile(dir=destination.parent, mode="w", encoding="utf-8", delete=False)
    temporary = Path(candidate.name)
    try:
        with candidate:
            candidate.write(serialized)
        temporary.chmod(destination.stat().st_mode & 0o777 if destination.exists() else 0o644)
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    serialized = json.dumps(assemble(), indent=2, ensure_ascii=False) + "\n"
    destination = ROOT / "parity-manifest.json"
    if args.check:
        require(destination.read_text() == serialized, "Manifest differs. Run npm run blueprint:generate")
    else:
        publish_manifest(destination, serialized)
    print(f"Reconciled {len(EXPECTED)} features in 29 areas against both sources.")


if __name__ == "__main__":
    main()
