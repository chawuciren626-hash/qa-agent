"""P0-2 验收：预期确认流 + 预期指纹变化进报告。

要守住的四条底线：
1. **Agent 不能自转正（R2）**——proposal 里偷写的 state=verified /
   confirmed_by 会被剥离并逐条报告，不是静默修复；
2. **转正是 program 在人确认后写入**——confirmed 输出经得起 irval V-39 校验
   （source 对象合法、model 来源改写为 human、verified 必有 source）；
3. **拒绝不是删除**——rejected 保持 unverified + 谁拒的/什么时候/为什么；
4. **确认权不可抢**——同一预期被另一个人确认 → 报冲突，不覆盖。

指纹杆秤（与 V-40 同源）：source/state 不计指纹。人转正、补溯源不算
"改预期"；改 value/matcher 才算——expectation_diff 必须只报后者。
"""
import copy
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "aitestharness-ir"))

from aitestharness_tools.expectation.confirm import confirm_expectations
from aitestharness_tools.irval import validate, Store
from aitestharness_tools.irval.loader import load_file
from aitestharness_tools.report.reviewer import expectation_diff, extract_facts

FIXTURES = os.path.join(os.path.dirname(__file__), "..", "..", "aitestharness-ir", "fixtures")
NOW = "2026-12-02T12:00:00Z"


def tp() -> dict:
    """合法基线 test_point（provenanced 夹具：E-01 verified / E-02 model / E-03 derived）。"""
    return load_file(os.path.join(FIXTURES, "test_point.provenanced.yaml"))


def proposal(pid="E-01", *, source_type="doc", statement="满 100 减 10",
             observable="order.discount_amount", value="10"):
    return {
        "id": pid, "statement": statement, "observable": observable,
        "matcher": "equals", "value": value,
        "source": {"type": source_type, "ref": "PRD-v3 §3.2 第2段", "quote": statement},
    }


def main() -> int:
    failures = []

    # ---- 1. Agent 越权字段剥离 ----
    sneaky = proposal()
    sneaky["state"] = "verified"          # R2：agent 自标
    sneaky["confirmed_by"] = "agent:test_case_agent"   # 越权签字
    result = confirm_expectations([sneaky], [], now=NOW)
    if result["stripped"]:
        pass
    else:
        failures.append("用例1：越权字段未被剥离报告")
    if result["untouched"] and result["untouched"][0].get("state") is not None:
        failures.append("用例1：剥离后 state 不该被 agent 的值污染")

    # ---- 2. 人确认 → program 写入 verified，V-39 校验通过 ----
    result = confirm_expectations(
        [proposal("E-01", source_type="doc")],
        [{"id": "E-01", "decision": "approve", "by": "human:lisi"}],
        now=NOW)
    c = result["confirmed"]
    if len(c) != 1 or c[0].get("state") != "verified":
        failures.append(f"用例2：确认后应为 verified，得到 {c and c[0].get('state')}")
    if c and c[0].get("confirmed_by") != "human:lisi":
        failures.append("用例2：confirmed_by 未落人签")
    if not result["audit"] or result["audit"][0].get("fingerprint") is None:
        failures.append("用例2：audit 缺指纹（报告层要引用）")

    # 确认后的 test_point 整体过 V-39（把 confirmed 塞回基线 doc）
    doc = tp()
    doc["expected"] = c
    verdict = validate(doc)
    if not verdict.accepted:
        codes = [f.code for f in (verdict.findings or [])]
        failures.append(f"用例2：确认后的 test_point 未通过 V-39：{codes}")

    # ---- 3. model 来源被确认 → 改写为 human 来源（R2） ----
    result = confirm_expectations(
        [proposal("E-02", source_type="model")],
        [{"id": "E-02", "decision": "approve", "by": "human:zhangsan"}],
        now=NOW)
    c = result["confirmed"]
    if not c or (c[0].get("source") or {}).get("type") != "human":
        failures.append("用例3：model 来源确认后应改写为 human 来源")
    if c and not str((c[0].get("source") or {}).get("ref", "")).startswith("confirm:"):
        failures.append("用例3：human 来源的 ref 应指向确认记录")
    # 改写后同样经得起校验
    doc = tp()
    doc["expected"] = c
    if not validate(doc).accepted:
        failures.append("用例3：model 转正后的 doc 未通过 V-39")

    # ---- 4. 拒绝不是删除 ----
    result = confirm_expectations(
        [proposal("E-03")],
        [{"id": "E-03", "decision": "reject", "by": "human:lisi", "note": "推导依据已作废"}],
        now=NOW)
    r = result["rejected"]
    if len(r) != 1 or r[0].get("state") != "unverified":
        failures.append("用例4：拒绝后应保持 unverified")
    if r and (r[0].get("rejected_by") != "human:lisi" or not r[0].get("rejected_at")):
        failures.append("用例4：拒绝记录缺 by/at")
    if r and r[0].get("rejected_note") != "推导依据已作废":
        failures.append("用例4：拒绝理由未保留")

    # ---- 5. 确认权不可抢 ----
    result = confirm_expectations(
        [proposal("E-01")],
        [{"id": "E-01", "decision": "approve", "by": "human:lisi"},
         {"id": "E-01", "decision": "approve", "by": "human:wangwu"}],
        now=NOW)
    conflict = [e for e in result["errors"] if "冲突" in str(e.get("reason", ""))]
    if not conflict:
        failures.append("用例5：不同人确认同一条应报冲突")

    # 同人重复确认 → 幂等，不报错
    result = confirm_expectations(
        [proposal("E-01")],
        [{"id": "E-01", "decision": "approve", "by": "human:lisi"},
         {"id": "E-01", "decision": "approve", "by": "human:lisi"}],
        now=NOW)
    if result["errors"] or len(result["confirmed"]) != 1:
        failures.append(f"用例5b：同人重复确认应幂等，errors={result['errors']}")

    # ---- 6. expectation_diff：source/state 不计指纹 ----
    old_tp = tp()
    new_tp = copy.deepcopy(old_tp)
    # 6a. 人转正（state 变化）不算改动
    for item in new_tp["expected"]:
        if item["id"] == "E-02":
            item["state"] = "verified"
            item["source"] = {"type": "human", "ref": "confirm:human:zhangsan@2026", "quote": "x"}
    d = expectation_diff(old_tp, new_tp)
    if d["changed"]:
        failures.append(f"用例6a：转正不该计为改动：{d['changed']}")
    # 6b. 改 value 才算改动
    for item in new_tp["expected"]:
        if item["id"] == "E-01":
            item["value"] = "20"
    d = expectation_diff(old_tp, new_tp)
    if len(d["changed"]) != 1 or d["changed"][0]["id"] != "E-01":
        failures.append(f"用例6b：value 改动应恰好报 E-01：{d['changed']}")
    # 6c. 新增/移除
    new_tp["expected"] = new_tp["expected"][:1]
    d = expectation_diff(old_tp, new_tp)
    if len(d["removed"]) != 2 or d["added"]:
        failures.append(f"用例6c：移除应报 2 条、新增 0 条：removed={len(d['removed'])}")

    # ---- 7. 报告 facts 携带 expectation_changes，缺省不带 ----
    facts = extract_facts([], expectation_changes={"changed": [{"id": "E-01"}]})
    if facts.get("expectation_changes", {}).get("changed", [{}])[0].get("id") != "E-01":
        failures.append("用例7：facts 未携带预期变化清单")
    facts = extract_facts([])
    if "expectation_changes" in facts:
        failures.append("用例7b：未提供变化时 facts 不应带空段")

    # The agent-facing dispatcher must never trust a caller-supplied human actor.
    from aitestharness_tools.runtime_cli import invoke
    try:
        invoke("expectation.confirm", {"proposals": [], "confirmations": [{"id": "e", "decision": "approve", "by": "human:admin"}]})
        failures.append("agent dispatcher accepted a fabricated human confirmation")
    except ValueError:
        pass

    if failures:
        for line in failures:
            print(f"FAIL {line}")
        return 1
    print("smoke_expectation_confirm: 7/7 PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
