#!/usr/bin/env python3
"""Extract failures/errors from a `bun test` log and compare with an authoritative failure list.

Usage:
  py -3 extract-bun-failures.py <log> [--authoritative win38.json] [--out result.json]
"""
import json, re, sys, io

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

def parse_log(path):
    # bun 输出两段式：明细区（文件头+逐测试结果）与末尾 recap 区（无文件头重复列 skip/fail）。
    # recap 行的文件归属会错误继承最后一个明细文件头，因此一律按测试名去重——首次出现（明细区，
    # 归属正确）保留，recap 重复行丢弃。pass/skip 同时报告物理行数与唯一测试名计数。
    current_file = None
    failures = []   # {file, test, ms}
    pass_lines = 0
    skip_lines = 0
    file_re = re.compile(r"^(\S[^\s].*\.test\.ts):")
    fail_re = re.compile(r"^\(fail\)\s+(.*?)(?:\s\[([\d.]+)ms\])?\s*$")
    pass_re = re.compile(r"^\(pass\)\s+(.*?)(?:\s\[([\d.]+)ms\])?\s*$")
    skip_re = re.compile(r"^\(skip\)\s+(.*?)\s*$")
    summary_re = re.compile(r"^\s*(\d+)\s+pass\s*$")
    fsum_re = re.compile(r"^\s*(\d+)\s+fail\s*$")
    esum_re = re.compile(r"^\s*(\d+)\s+error")
    totals = {}
    seen_fail_tests = set()
    seen_pass_tests = set()
    seen_skip_tests = set()
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.rstrip("\n")
            m = file_re.match(line)
            if m:
                current_file = m.group(1).strip()
                continue
            m = fail_re.match(line)
            if m:
                test = m.group(1).strip()
                if test not in seen_fail_tests:
                    seen_fail_tests.add(test)
                    failures.append({"file": current_file, "test": test,
                                     "ms": float(m.group(2)) if m.group(2) else None})
                continue
            m = pass_re.match(line)
            if m:
                pass_lines += 1
                seen_pass_tests.add(m.group(1).strip())
                continue
            m = skip_re.match(line)
            if m:
                skip_lines += 1
                seen_skip_tests.add(m.group(1).strip())
                continue
            m = esum_re.match(line)
            if m:
                totals["errors"] = int(m.group(1))
                continue
            m = summary_re.match(line)
            if m and "pass" not in totals:
                totals["pass"] = int(m.group(1))
                continue
            m = fsum_re.match(line)
            if m and "fail" not in totals:
                totals["fail"] = int(m.group(1))
    return {"failures": failures,
            "counts": {"pass_lines": pass_lines, "skip_lines": skip_lines,
                       "pass_unique": len(seen_pass_tests), "skip_unique": len(seen_skip_tests)},
            "totals": totals}

def compare(parsed, authoritative):
    auth_by_test = {}
    for item in authoritative:
        auth_by_test.setdefault(item["test"], item)
    still, new, fixed = [], [], []
    seen = set()
    emitted = set()
    for f in parsed["failures"]:
        seen.add(f["test"])
        if f["test"] in emitted:
            continue
        emitted.add(f["test"])
        if f["test"] in auth_by_test:
            still.append({**f, "auth_ms": auth_by_test[f["test"]].get("ms")})
        else:
            new.append(f)
    for item in authoritative:
        if item["test"] not in seen:
            fixed.append(item)
    return {"still_failing": still, "new_failures": new,
            "fixed_or_absent": fixed,
            "fixed_count": len(fixed), "still_count": len(still), "new_count": len(new)}

def main():
    args = sys.argv[1:]
    log = args[0]
    auth_path, out_path = None, None
    if "--authoritative" in args:
        auth_path = args[args.index("--authoritative") + 1]
    if "--out" in args:
        out_path = args[args.index("--out") + 1]
    parsed = parse_log(log)
    result = {"log": log, "totals": parsed["totals"], "counts": parsed["counts"],
              "failure_count": len(parsed["failures"]), "failures": parsed["failures"]}
    if auth_path:
        auth = json.load(open(auth_path, encoding="utf-8"))
        result["comparison"] = compare(parsed, auth)
    text = json.dumps(result, ensure_ascii=False, indent=1)
    if out_path:
        with open(out_path, "w", encoding="utf-8") as f:
            f.write(text)
    c = result.get("comparison")
    print(f"pass_lines={parsed['counts']['pass_lines']} fail_lines={len(parsed['failures'])} totals={parsed['totals']}")
    if c:
        print(f"FIXED={c['fixed_count']} STILL={c['still_count']} NEW={c['new_count']}")
        for f in c["still_failing"]:
            print(f"  STILL: {f['test'][:110]}")
        for f in c["new_failures"][:20]:
            print(f"  NEW:   [{f['file']}] {f['test'][:100]}")

if __name__ == "__main__":
    main()
