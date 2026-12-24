#!/usr/bin/env python3
"""Map a final `bun test` log onto the Release-C2 77-failure baseline.

The parser keeps the first detailed occurrence of each test name and discards
Bun's end-of-run failure recap, whose lines have no reliable file association.
Statuses are evidence-oriented first-pass classifications; release owners can
supply JSON overrides for platform/environment/manual conclusions.
"""
import argparse
import io
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

FILE_RE = re.compile(r"^(\S[^\s].*\.test\.tsx?):")
RESULT_RE = re.compile(r"^\((pass|fail|skip)\)\s+(.*?)(?:\s\[([\d.]+)ms\])?\s*$")
SUMMARY_RES = {
    "pass": re.compile(r"^\s*(\d+)\s+pass\s*$"),
    "fail": re.compile(r"^\s*(\d+)\s+fail\s*$"),
    "errors": re.compile(r"^\s*(\d+)\s+error"),
    "expectCalls": re.compile(r"^\s*(\d+)\s+expect\(\) calls\s*$"),
}
RAN_RE = re.compile(r"^Ran\s+(\d+)\s+tests\s+across\s+(\d+)\s+files\.?(?:\s+\[([\d.]+)s\])?")
EXIT_RE = re.compile(r"^EXIT=(\d+)\s*$")


def parse_log(path: Path):
    current_file = None
    tests = {}
    totals = {}
    ran = {}
    exit_code = None
    pass_lines = fail_lines = skip_lines = 0
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.rstrip("\r")
        m = FILE_RE.match(line)
        if m:
            current_file = m.group(1).strip()
            continue
        m = RESULT_RE.match(line)
        if m:
            status, test, ms = m.groups()
            if status == "pass":
                pass_lines += 1
            elif status == "fail":
                fail_lines += 1
            else:
                skip_lines += 1
            # First occurrence is in the detailed per-file section. Repeated
            # end-of-run recap rows are ignored by not overwriting the entry.
            if test not in tests:
                tests[test] = {
                    "test": test,
                    "file": current_file,
                    "status": status,
                    "ms": float(ms) if ms else None,
                }
            continue
        for key, rx in SUMMARY_RES.items():
            m = rx.match(line)
            if m:
                # Nested Bun suites can print their own small summaries. The
                # final process summary is the last one in the log.
                totals[key] = int(m.group(1))
                break
        else:
            m = RAN_RE.match(line)
            if m:
                ran = {"tests": int(m.group(1)), "files": int(m.group(2)), "seconds": float(m.group(3)) if m.group(3) else None}
                continue
            m = EXIT_RE.match(line)
            if m:
                exit_code = int(m.group(1))
    return {
        "tests": tests,
        "totals": totals,
        "ran": ran,
        "exitCode": exit_code,
        "physicalResultLines": {"pass": pass_lines, "fail": fail_lines, "skip": skip_lines},
    }


def load_entries(path: Path | None):
    if not path:
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(data, dict):
        return data.get("entries", [])
    return data


def default_status(entry, observed, priority=False):
    c2_group = entry.get("c2Group", "")
    if observed is None:
        return "NOT-RUN"
    if observed["status"] == "fail":
        return "STILL-FAILING"
    if observed["status"] == "skip":
        if any(token in c2_group for token in ("posix", "macos", "symlink", "native_messaging")):
            return "PLATFORM-SPECIFIC"
        return "NOT-RUN"
    if observed["status"] == "pass":
        if "fixed_outdated" in c2_group or "stale_fixture" in c2_group:
            return "TEST-FIXTURE-FIXED"
        return "FIXED"
    return "NOT-RUN"


def map_entries(entries, tests, overrides, priority=False):
    out = []
    counts = {}
    override_by_test = {item.get("test"): item for item in overrides}
    for entry in entries:
        test = entry.get("test")
        observed = tests.get(test)
        override = override_by_test.get(test, {})
        status = override.get("status") or default_status(entry, observed, priority)
        row = {
            **entry,
            "releaseDStatus": status,
            "releaseDFinalResult": observed,
            "releaseDNotes": override.get("notes", entry.get("releaseDNotes")),
            "releaseDEvidence": override.get("evidence"),
        }
        counts[status] = counts.get(status, 0) + 1
        out.append(row)
    return out, counts


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("log")
    ap.add_argument("--c2-baseline")
    ap.add_argument("--priority-baseline")
    ap.add_argument("--overrides")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    log_path = Path(args.log)
    parsed = parse_log(log_path)
    tests = parsed["tests"]
    overrides = []
    if args.overrides:
        override_data = json.loads(Path(args.overrides).read_text(encoding="utf-8"))
        overrides = override_data.get("entries", override_data if isinstance(override_data, list) else [])

    c2_entries = load_entries(Path(args.c2_baseline)) if args.c2_baseline else []
    priority_entries = load_entries(Path(args.priority_baseline)) if args.priority_baseline else []
    c2_map, c2_counts = map_entries(c2_entries, tests, overrides)
    priority_map, priority_counts = map_entries(priority_entries, tests, overrides, priority=True)

    baseline_names = {entry.get("test") for entry in c2_entries}
    new_failures = [item for item in tests.values() if item["status"] == "fail" and item["test"] not in baseline_names]
    result = {
        "schemaVersion": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "log": str(log_path),
        "totals": parsed["totals"],
        "ran": parsed["ran"],
        "exitCode": parsed["exitCode"],
        "physicalResultLines": parsed["physicalResultLines"],
        "uniqueResultNames": len(tests),
        "observedFailureCount": sum(1 for item in tests.values() if item["status"] == "fail"),
        "c2Baseline": {"total": len(c2_entries), "statusCounts": c2_counts, "entries": c2_map},
        "priority19": {"total": len(priority_entries), "statusCounts": priority_counts, "entries": priority_map},
        "newFailures": new_failures,
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        "totals": result["totals"],
        "ran": result["ran"],
        "exitCode": result["exitCode"],
        "c2StatusCounts": c2_counts,
        "priority19StatusCounts": priority_counts,
        "newFailureCount": len(new_failures),
        "out": str(out),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
