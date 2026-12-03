"""P0-1 验收：R1~R5 封顶（verdict.cap）。

要守住的三条底线：
1. **pass 必须有背书**——decide 断言引用的预期 verified，pass 才站得住；
   引用未确认（或模型推测），verdict 上限是 inconclusive（R3/R4 一票通过制）。
2. **看不到不等于没问题**——没提供产物库、链路断裂，同样封顶，理由写清缺什么。
3. **封顶不越权**——fail/inconclusive 原样返回（它们不需要背书）；
   已封顶的再进来不重复封（幂等）。

夹具直接用 aitestharness-ir 的合法基线：exec.pass / plan / case / test_point
构成一条完整断言链。用兄弟包的夹具有个额外意义——单源化之后两包共享同一套
契约基线，任何一边改契约，这组测试立刻红。
"""
import copy
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "aitestharness-ir"))

from aitestharness_tools.exec.verdict_cap import cap_exec_verdict

from irval.loader import load_file   # noqa: E402  （用 irval 自己的加载器读基线）

FIXTURES = os.path.join(os.path.dirname(__file__), "..", "..", "aitestharness-ir", "fixtures")


def load(name: str) -> dict:
    return load_file(os.path.join(FIXTURES, name))


def base_pass_exec() -> dict:
    return load("_baseline-exec-pass.yaml")


def full_store(tp: dict) -> list:
    docs = [tp, load("plan.valid.yaml"), load("case.valid.yaml")]
    return docs


def tp_with_state(state: str) -> dict:
    """TP-0045-02@1 的 E-01 置为指定 state，并带 doc 溯源（R1：无源即无信）。"""
    tp = load("test_point.valid.yaml")
    for item in tp.get("expected") or []:
        if item.get("id") == "E-01":
            item["state"] = state
            item["source"] = {"type": "doc", "ref": "PRD-v3 §3.2 第2段", "quote": "满 100 减 10"}
    return tp


def main() -> int:
    failures = []

    # 1. pass + verified 背书 → 不封顶
    doc = cap_exec_verdict(base_pass_exec(), full_store(tp_with_state("verified")))
    if doc["verdict"] != "pass":
        failures.append(f"用例1：verified 背书的 pass 不该被封顶，得到 {doc['verdict']}")
    if "verdict_cap" in doc and doc["verdict_cap"].get("applied"):
        failures.append("用例1：不应写入 applied=true 的 verdict_cap")

    # 2. pass + 预期明确 unverified → 封顶 inconclusive（R3/R4）
    doc = cap_exec_verdict(base_pass_exec(), full_store(tp_with_state("unverified")))
    if doc["verdict"] != "inconclusive":
        failures.append(f"用例2：unverified 预期上的 pass 应封顶，得到 {doc['verdict']}")
    cap = doc.get("verdict_cap") or {}
    if not (cap.get("applied") and cap.get("original_verdict") == "pass"):
        failures.append("用例2：verdict_cap 段不完整（applied/original_verdict）")
    if doc.get("inconclusive_kind") != "unverified_expectation":
        failures.append("用例2：inconclusive_kind 缺失，报告层无从分类")
    if "一票通过制" not in str(cap.get("reason", "")):
        failures.append(f"用例2：封顶理由应指明 R3/R4 一票通过制，实际 {cap.get('reason')!r}")

    # 3. pass + 无产物库 → 封顶（看不到 ≠ 没问题）
    doc = cap_exec_verdict(base_pass_exec(), None)
    if doc["verdict"] != "inconclusive":
        failures.append(f"用例3：无产物库的 pass 应封顶，得到 {doc['verdict']}")
    if (doc.get("verdict_cap") or {}).get("trigger") != "no_store":
        failures.append("用例3：trigger 应为 no_store")

    # 4. fail 不越权改写
    failed = copy.deepcopy(base_pass_exec())
    failed["verdict"] = "fail"
    doc = cap_exec_verdict(failed, full_store(tp_with_state("unverified")))
    if doc["verdict"] != "fail":
        failures.append(f"用例4：fail 不该被封顶逻辑改写，得到 {doc['verdict']}")

    # 5. 幂等：封顶后的 doc 再进来不重复封、不叠加 verdict_cap
    once = cap_exec_verdict(base_pass_exec(), full_store(tp_with_state("unverified")))
    twice = cap_exec_verdict(once, full_store(tp_with_state("unverified")))
    if twice["verdict"] != "inconclusive" or twice.get("verdict_cap") != once.get("verdict_cap"):
        failures.append("用例5：重复封顶不幂等")

    # 6. 入参不被原地改写（调用方持有的原文档必须保持原样）
    original = base_pass_exec()
    cap_exec_verdict(original, full_store(tp_with_state("unverified")))
    if original.get("verdict") != "pass":
        failures.append("用例6：cap_exec_verdict 改写了入参")

    # 7. 自相矛盾的 doc（verdict_cap.applied=true 却 verdict=pass）→ 判定链拒，
    #    封顶后收敛为一致状态
    conflict = load("exec.verdict-cap-conflict.yaml")
    doc = cap_exec_verdict(conflict, full_store(tp_with_state("verified")))
    if doc["verdict"] != "inconclusive":
        failures.append(f"用例7：自相矛盾的 pass 应回收敛到 inconclusive，得到 {doc['verdict']}")

    if failures:
        for line in failures:
            print(f"FAIL {line}")
        return 1
    print("smoke_verdict_cap: 7/7 PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
