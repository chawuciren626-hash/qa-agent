"""P0-1d 验收：引擎 exec → 契约 exec 适配 + 封顶链路打通。

要守住的四条底线：
1. **适配产出是合法契约文档**——S 层全绿（id/头/枚举/inconclusive_kind 全过关），
   引擎 pass 走得进判定链（此前格式不相认，只能落 no_store 兜底）；
2. **有损投影是显式清单**——teardown/halt/consistency 不进契约，但留在引擎
   原文档，两份按 exec_id 关联；丢了什么必须列在 _LOSSY 里；
3. **映射不编事实**——引擎 step 的 error 状态不在契约枚举 → 映射 fail + raw_status
   留原文；inconclusive 必给 kind（V-21），映射表覆盖不了的用 precondition_unmet
   并把原文写进 verdict_reason；
4. **封顶对两种格式行为一致**——引擎 pass + verified 背书 → 保留 pass；
   引擎 pass + 无背书/无库 → 封顶。契约格式的老行为一分不变。
"""
import copy
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "aitestharness-ir"))

from aitestharness_tools.exec.contract import _LOSSY, is_engine_exec, to_contract_exec
from aitestharness_tools.exec.verdict_cap import cap_exec_verdict
from aitestharness_tools.irval import validate, Store
from aitestharness_tools.irval.loader import load_file

FIXTURES = os.path.join(os.path.dirname(__file__), "..", "..", "aitestharness-ir", "fixtures")


def load(name):
    return load_file(os.path.join(FIXTURES, name))


def engine_exec(verdict="pass", *, plan_id="PLAN-00123", plan_ver=1,
                step_status="pass", decide_passed=True, halt=None):
    """最小引擎格式 exec（_build_exec 的形状投影）。"""
    return {
        "type": "exec",
        "plan": {"id": plan_id, "version": plan_ver},
        "driver": "web",
        "engine_version": "0.9.1",
        "schema_version": "1.0",
        "started_at": "2026-12-02T12:00:00Z",
        "finished_at": "2026-12-02T12:00:02Z",
        "verdict": verdict,
        "consistency": {"status": "not_verified", "repeats": 0},
        "teardown": {"status": "not_run", "steps": [], "verify": [], "residue": []},
        "halt": halt,
        "steps": [{
            "index": 0, "status": step_status, "assertions": [{
                "index": 0, "type": "text_equals", "matcher": "equals",
                "expected": "0", "actual": "0", "decide": True, "level": "decide",
                "passed": decide_passed, "source": "TP-0045-02@1#E-01",
            }],
            "waits": [], "duration_ms": 210, "extracted_keys": [],
            "failure_kind": None, "attribution": None, "locator": None,
        }],
        "evidence_refs": ["evidence://PLAN-00123/step-0"],
    }


def full_store(tp):
    return [tp, load("plan.valid.yaml"), load("case.valid.yaml")]


def tp_verified():
    tp = load("test_point.valid.yaml")
    for item in tp.get("expected") or []:
        if item.get("id") == "E-01":
            item["state"] = "verified"
            item["source"] = {"type": "doc", "ref": "PRD-v3 §3.2 第2段", "quote": "满 100 减 10"}
    return tp


def main() -> int:
    failures = []

    # ---- 1. 适配产出是合法契约文档（S 层全绿）----
    doc = to_contract_exec(engine_exec(), project="proj-internal-crm", module="order")
    result = validate(doc)
    if not result.accepted:
        codes = [(f.rule, f.code, f.field) for f in (result.findings or [])]
        failures.append(f"用例1：适配文档未过 S 层：{codes}")
    if not (doc["plan_ref"] == "PLAN-00123@1" and doc["verdict"] == "pass"):
        failures.append("用例1：plan_ref/verdict 投影错误")

    # ---- 2. 有损投影是显式清单 ----
    for field in ("consistency", "teardown", "halt", "authorization", "engine_version"):
        if field in doc:
            failures.append(f"用例2：契约文档不该带 {field}（应留在引擎原文档）")
        if field not in _LOSSY:
            failures.append(f"用例2：{field} 丢失但不在 _LOSSY 清单——丢得不明不白")

    # ---- 3. inconclusive 必给 kind，映射不编事实 ----
    doc = to_contract_exec(engine_exec("inconclusive",
                                        halt={"stage": "step", "step": 0,
                                              "attribution": "env",
                                              "because": "浏览器崩溃"}),
                           project="p", module="m")
    if doc["inconclusive_kind"] != "env_unreachable":
        failures.append(f"用例3：env 中断应映射 env_unreachable，得到 {doc['inconclusive_kind']}")
    if "浏览器崩溃" not in str(doc.get("verdict_reason", "")):
        failures.append("用例3：原文原因没进 verdict_reason")
    result = validate(doc)
    if not result.accepted:
        codes = [(f.rule, f.code) for f in (result.findings or [])]
        failures.append(f"用例3：inconclusive 适配文档未过校验：{codes}")

    # 引擎 step error → 契约 fail + raw_status
    doc = to_contract_exec(engine_exec("fail", step_status="error"), project="p", module="m")
    if doc["steps"][0]["status"] != "fail" or doc["steps"][0].get("raw_status") != "error":
        failures.append("用例3b：error 状态应映射 fail 且保留 raw_status")

    # ---- 4. 封顶链路对两种格式行为一致 ----
    # 4a. 引擎 pass + verified 背书 → 保留 pass（此前一律 no_store 封顶）
    capped = cap_exec_verdict(engine_exec(), full_store(tp_verified()),
                              project="proj-internal-crm", module="order")
    if capped["verdict"] != "pass":
        failures.append(f"用例4a：引擎 pass + verified 背书应保留，得到 {capped['verdict']}"
                        f"（封顶理由：{capped.get('verdict_cap', {}).get('trigger')}）")
    # 4b. 引擎 pass + unverified → 封顶（V-39 链路对引擎格式生效）
    tp = load("test_point.valid.yaml")
    for item in tp.get("expected") or []:
        if item.get("id") == "E-01":
            item["state"] = "unverified"
            item["source"] = {"type": "doc", "ref": "PRD-v3 §3.2 第2段", "quote": "满 100 减 10"}
    capped = cap_exec_verdict(engine_exec(), full_store(tp), project="p", module="m")
    if capped["verdict"] != "inconclusive" or capped.get("verdict_cap", {}).get("trigger") != "chain":
        failures.append(f"用例4b：引擎 pass + unverified 应走链路封顶，得到 {capped['verdict']}")
    # 4c. 引擎 pass + 无库 → no_store 封顶（老兜底不变）
    capped = cap_exec_verdict(engine_exec(), None, project="p", module="m")
    if capped["verdict"] != "inconclusive" or capped.get("verdict_cap", {}).get("trigger") != "no_store":
        failures.append("用例4c：无库兜底应保持")
    # 4d. 契约格式老行为回归（smoke_verdict_cap 全量另行跑）
    contract_doc = load("_baseline-exec-pass.yaml")
    capped = cap_exec_verdict(copy.deepcopy(contract_doc),
                              full_store(tp_verified()))
    if capped["verdict"] != "pass":
        failures.append("用例4d：契约格式 verified 背书回归失败")
    # 4e. 非 exec 且非引擎格式 → 拒绝
    try:
        cap_exec_verdict({"type": "case", "id": "X"})
        failures.append("用例4e：非 exec 输入未被拒绝")
    except (TypeError, ValueError):
        pass

    # ---- 5. case_ref 由调用方传，不编 ----
    doc = to_contract_exec(engine_exec(), project="p", module="m", case_ref="CASE-00123@1")
    if doc["case_ref"] != "CASE-00123@1":
        failures.append("用例5：case_ref 未透传")
    doc = to_contract_exec(engine_exec(), project="p", module="m")
    if doc["case_ref"] is not None:
        failures.append("用例5b：不传 case_ref 应为 None，不该编一个")

    if failures:
        for line in failures:
            print(f"FAIL {line}")
        return 1
    print("smoke_exec_contract: 5/5 PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
