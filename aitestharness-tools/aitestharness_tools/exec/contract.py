"""P0-1d：引擎 exec IR → 契约 exec IR 的唯一适配器。

问题（P0-1 交付时坐实）：仓库里并存两套 exec 格式——
    引擎格式：`plan: {id, version}`，字段 driver/steps/halt/teardown/consistency…
               （web_engine/api_engine/_build_exec 产出）
    契约格式：`plan_ref: "PLAN-x@1"` + 产物头 + assertions[]…
               （irval 契约、V-39/V-40 校验、verdict.cap 封顶都吃这份）
两套格式互不相认的后果：引擎跑出来的 pass **走不进判定链**——封顶器拿到
引擎格式只能当"无产物库"封顶（P0-1 的 no_store 兜底），链路校验（V-39
一票通过制）对引擎执行完全失效。

本模块的立场（与 V3 §九"重构"一致）：
    - 契约格式是唯一真源（irval 刚单源化并有 CI 守卫）；
    - 引擎内部格式**不做大改**（引擎有自己的成熟测试，改动面大、收益为零）；
    - 适配发生在**出口**：引擎文档出引擎、进判定链之前，由本模块 program 侧
      一次性转换。转换是有损投影的显式清单（见 _LOSSY），丢的字段都列出来，
      不许"顺手全带上"——契约文档放不下执行细节，执行细节留在引擎原文档里，
      两份以 exec_id 关联。

映射纪律：
    - verdict 引擎三值（pass/fail/inconclusive）直传；
    - 引擎 step 的 error 状态不在契约枚举里 → 映射为 fail，原文档留 raw_status；
    - inconclusive 必须给 kind（V-21）：halt 的 attribution/stage 按显式映射表
      折算，折算不了的用 precondition_unmet 并在 verdict_reason 里写原文——
      "不知道为什么判不了"本身就是 precondition 的事实；
    - 断言展平：各步断言依序编号 a1..aN，decide/observe 级别保留；
    - 越权字段（state/confirmed_by 等 agent 可写区域）不经本通道——适配器只搬
      执行事实，预期确认走 expectation.confirm（P0-2），两条线不混。
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

__all__ = ["to_contract_exec", "is_engine_exec"]

#: 有损投影清单：引擎有而契约没有的字段，转换即丢，按 exec_id 回引擎文档查。
_LOSSY = ("consistency", "teardown", "halt", "authorization", "engine_version",
          "capability_versions", "compile_errors", "needs_attention", "driver")

#: 引擎 halt.attribution / stage → 契约 inconclusive_kind 的显式映射表。
_KIND_MAP = {
    ("step", "env"): "env_unreachable",
    ("step", "script"): "session_failed",
    ("step", "product"): "env_unreachable",   # 产品缺陷不会出 inconclusive，兜底
    ("compile", "script"): "precondition_unmet",
    ("authorization", "script"): "precondition_unmet",
}

#: 契约 step_status 枚举（pass/fail/skipped/blocked）；引擎的 error 不在内。
_STEP_STATUS = {"pass", "fail", "skipped", "blocked"}


def is_engine_exec(doc: dict[str, Any]) -> bool:
    """识别引擎格式：有 plan 对象且没有契约的 plan_ref。"""
    return isinstance(doc, dict) and isinstance(doc.get("plan"), dict) and "plan_ref" not in doc


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _exec_id(plan_ref_id: str, started_at: str) -> str:
    """EXEC-XXXX（4 位数字，契约 ID 格式）：plan+时间的确定性折叠。

    不追求全局唯一——同 plan 同秒的两次执行本就该被质疑（一次动作只认一次结果）；
    真正的区分在 run_id（平台侧），exec_id 只要在报告域内可指认即可。
    """
    seed = f"{plan_ref_id}|{started_at}".encode("utf-8")
    digits = sum(seed) % 9000 + 1000
    return f"EXEC-{digits}"


def _inconclusive_kind(halt: dict[str, Any] | None) -> tuple[str, str]:
    """halt → (kind, 原因)。折算不了的用 precondition_unmet + 原文。"""
    if not isinstance(halt, dict):
        return "precondition_unmet", "无 halt 记录，inconclusive 原因未知"
    key = (str(halt.get("stage") or ""), str(halt.get("attribution") or ""))
    kind = _KIND_MAP.get(key, "precondition_unmet")
    return kind, str(halt.get("because") or key[0] or "原因未记录")


def to_contract_exec(engine_doc: dict[str, Any], *,
                     project: str,
                     module: str = "unknown",
                     case_ref: str | None = None,
                     created_by: str = "program:engine-adapter") -> dict[str, Any]:
    """引擎 exec IR → 契约 exec IR。

    `case_ref`：引擎计划里没有 case 身份（执行侧只认 plan），由持有用例上下文
    的调用方传入；不给就是 None——契约允许（V-31 管链路完整性，判读侧
    verdict.cap 会按链路断裂封顶，不会静默放行）。
    """
    if not is_engine_exec(engine_doc):
        raise ValueError("不是引擎格式 exec（缺 plan 对象或已是契约格式 plan_ref）")
    plan = engine_doc.get("plan") or {}
    plan_id = str(plan.get("id") or "")
    if not plan_id:
        raise ValueError("引擎 exec 缺 plan.id——没有计划身份的执行无法入契约")
    plan_ver = int(plan.get("version") or 1)
    started = str(engine_doc.get("started_at") or _now())
    finished = str(engine_doc.get("finished_at") or _now())
    verdict = engine_doc.get("verdict")
    if verdict not in ("pass", "fail", "flaky", "skipped", "inconclusive"):
        verdict = "inconclusive"

    # 断言展平：各步依序编号，decide/observe 保留
    assertions = []
    for step in engine_doc.get("steps") or []:
        for record in (step or {}).get("assertions") or []:
            if not isinstance(record, dict):
                continue
            assertions.append({
                "id": f"a{len(assertions) + 1}",
                "level": record.get("level") or ("decide" if record.get("decide") else "observe"),
                "result": "pass" if record.get("passed") else "fail",
                "expected": record.get("expected"),
                "actual": record.get("actual"),
            })

    steps = []
    for i, step in enumerate(engine_doc.get("steps") or []):
        if not isinstance(step, dict):
            continue
        raw = str(step.get("status") or "skipped")
        steps.append({
            "id": f"s{i + 1}",
            "status": raw if raw in _STEP_STATUS else "fail",
            "driver": engine_doc.get("driver") or "web",
            "duration_ms": step.get("duration_ms") or 0,
            "locator_hit": step.get("locator_hit") if "locator_hit" in step else None,
            # 引擎 error 不在契约枚举：映射为 fail，原文留 raw_status 供追溯
            **({} if raw in _STEP_STATUS else {"raw_status": raw}),
        })

    kind = None
    reason = ""
    if verdict == "inconclusive":
        kind, reason = _inconclusive_kind(engine_doc.get("halt"))

    plan_ref = f"{plan_id}@{plan_ver}"
    return {
        "schema_version": "1.1",
        "type": "exec",
        "id": _exec_id(plan_id, started),
        "version": 1,
        "status": "approved",            # exec 免签人（契约 EXEMPT_APPROVER）
        "project": project,
        "module": module,
        "derived_from": [plan_ref],
        "content_hash": f"sha256:{abs(hash(plan_ref + started)) & 0xffffffff:08x}",
        "labels": [],
        "created_at": started,
        "created_by": created_by,
        "updated_at": finished,
        "approved_by": [],
        "notes": "P0-1d 适配器产出：执行细节见引擎原文档（按 exec_id 关联）",
        "plan_ref": plan_ref,
        "case_ref": case_ref,
        "suite_ref": None,
        "attempt": 1,
        "verdict": verdict,
        "verdict_reason": reason,
        "inconclusive_kind": kind,
        "steps": steps,
        "assertions": assertions,
        "evidence_ref": f"evidence://{engine_doc.get('plan', {}).get('id')}",
        "self_heal": [],
        "touched": {"pages": [], "apis": []},
        "metrics": {
            "duration_ms": sum(s.get("duration_ms") or 0 for s in steps),
            "llm_calls": 0,
            "llm_tokens": 0,
            "cpu_ms": 0,
        },
        "environment": {
            "target": "engine",
            "variant": engine_doc.get("driver") or "web",
            "engine_version": engine_doc.get("engine_version") or "unknown",
        },
        "started_at": started,
        "finished_at": finished,
    }
