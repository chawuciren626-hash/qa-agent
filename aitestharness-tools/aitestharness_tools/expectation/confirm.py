"""P0-2 预期确认流：Agent 只产 proposal，人确认后 program 写入。

铁律（V3 方案 §七.2，与 R1~R5 同源）：
    1. Agent 的 proposal 永远是 `unverified`——出现 `state: verified` /
       `confirmed_by` / `verified_at` 一律**剥离并报告**（分权模式与
       irval.ownership 一致：反序列化阶段剥离，不做"写后回滚"）；
    2. 转正是 program 动作：人确认记录进来，本模块写入 `state: verified` +
       `confirmed_by/confirmed_at`；模型来源（source.type=model）被确认后
       **来源改写为 human**（R2：模型不能自证，转正后的凭证是人签的字，
       不是模型的推测——原始来源留在 audit 里，不丢）；
    3. doc 来源被确认：source 保留 doc（人确认的是"这个读法"），
       state 照样只有人签过才变 verified；
    4. 幂等与冲突：同一预期被同一人重复确认 → 收敛为一次；被另一个人确认 →
       报冲突，不覆盖（覆盖别人的确认 = 确认权可以被抢）；
    5. 拒绝不是删除：rejected 的预期保持 unverified + 拒绝记录，
       "为什么这条预期没被认"必须可追溯；
    6. 指纹复用 irval 单源实现（xref_rules._expectation_fingerprint），
       语义一致：**不含 source/state**——补溯源、转正不算"改预期"，
       改 observable/matcher/value/statement 才算（V-40 的同一杆秤）。

为什么是独立模块而不是塞进 case_builder：确认流服务的是"用例产出之后、
执行收尾之前"的窗口，调用方是确认卡点（人工确认记录）落库后的回填动作，
不是生成动作。生成归 builder，转正归这里。
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Iterable

from ..irval.xref_rules import _expectation_fingerprint as expectation_fingerprint

__all__ = ["confirm_expectations", "expectation_fingerprint", "AGENT_FORBIDDEN_KEYS"]

#: agent 越权字段：这些是 program/human 的写入权（R2 + 分权）
AGENT_FORBIDDEN_KEYS = ("state", "confirmed_by", "confirmed_at", "verified_by", "verified_at")


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _confirm_ref(actor: str, at: str) -> str:
    """确认记录引用：`confirm:<actor>@<紧凑时间>`。

    故意不带大写字符（ISO 时间戳的 T/Z 会让 V-05 的口令启发式误伤——
    大写+小写+数字+特殊字符=疑似口令）。完整时间在 confirmed_at 字段里，
    ref 只需要能指到那条记录，不需要复述它。
    """
    digits = "".join(ch for ch in at if ch.isdigit())[:12]
    return f"confirm:{actor}@{digits}"


def _strip_agent_overreach(item: dict[str, Any], index: int, stripped: list[dict]) -> dict:
    """剥离 agent 越权字段并留痕。剥离不做静默修复——每一条都进报告。"""
    cleaned = dict(item)
    for key in AGENT_FORBIDDEN_KEYS:
        if key in cleaned:
            stripped.append({
                "index": index,
                "id": item.get("id"),
                "field": key,
                "value": cleaned.pop(key),
                "reason": "agent 无权写入（R2：转正是 program 在人确认后写入，不是 agent 自标）",
            })
    return cleaned


def _ensure_id(item: dict[str, Any], index: int) -> str:
    pid = item.get("id")
    if isinstance(pid, str) and pid.strip():
        return pid
    return f"E-{index + 1:02d}"


def confirm_expectations(
    proposals: Iterable[dict[str, Any]],
    confirmations: Iterable[dict[str, Any]],
    *,
    now: str | None = None,
) -> dict[str, Any]:
    """把人工确认记录应用到 agent 产出的预期 proposal 上。

    参数：
        proposals:     agent 产出的 `expected[]`（irval 契约格式；state 一律 unverified）
        confirmations: 人工确认记录 [{id, decision: approve|reject, by: "human:<x>", note?}]
        now:           写入时间（缺省取当前 UTC，测试可注入）

    返回：
        {confirmed, rejected, untouched, stripped, audit, errors}

    纪律：本函数不查"这个人有没有权确认这一条"——那是确认卡点（qa-confirm-gate）
    的事；这里只保证"确认动作发生时，写出来的东西经得起 V-39 校验"。
    """
    at = now or _now()
    stripped: list[dict] = []
    errors: list[dict] = []

    cleaned_list = []
    for index, raw in enumerate(proposals or []):
        if not isinstance(raw, dict):
            errors.append({"index": index, "reason": "预期必须是对象"})
            continue
        item = _strip_agent_overreach(raw, index, stripped)
        item["id"] = _ensure_id(item, index)
        cleaned_list.append(item)

    # 确认记录按 id 收敛；同人重复确认收敛为一次，不同人确认同一条 = 冲突
    by_id: dict[str, dict] = {}
    for record in confirmations or []:
        if not isinstance(record, dict):
            errors.append({"reason": f"确认记录必须是对象：{record!r}"})
            continue
        pid = str(record.get("id") or "")
        decision = record.get("decision")
        actor = str(record.get("by") or "")
        if not pid:
            errors.append({"reason": "确认记录缺 id", "record": record})
            continue
        if decision not in ("approve", "reject"):
            errors.append({"reason": f"decision 必须是 approve|reject，得到 {decision!r}", "id": pid})
            continue
        if not actor.startswith("human:"):
            errors.append({"reason": f"确认人必须是 human:<id>，得到 {actor!r}", "id": pid})
            continue
        prev = by_id.get(pid)
        if prev is None:
            by_id[pid] = {"id": pid, "decision": decision, "by": actor,
                          "note": record.get("note") or ""}
            continue
        if prev["by"] != actor:
            errors.append({
                "id": pid,
                "reason": f"确认权冲突：{prev['by']} 已确认过，{actor} 不得覆盖（先走确认卡点仲裁）",
            })
        elif prev["decision"] != decision:
            errors.append({"id": pid,
                           "reason": f"同一人前后 decision 不一致（{prev['decision']} / {decision}）"})

    confirmed: list[dict] = []
    rejected: list[dict] = []
    untouched: list[dict] = []
    audit: list[dict] = []

    for item in cleaned_list:
        pid = item["id"]
        record = by_id.get(pid)
        fp = expectation_fingerprint(item)
        if record is None:
            untouched.append(item)
            continue
        if record["decision"] == "reject":
            out = dict(item)
            out["state"] = "unverified"
            out["rejected_by"] = record["by"]
            out["rejected_at"] = at
            if record.get("note"):
                out["rejected_note"] = record["note"]
            rejected.append(out)
            audit.append({"id": pid, "action": "reject", "by": record["by"], "at": at,
                          "fingerprint": fp})
            continue

        # approve：写 verified；模型/推导来源被确认 → 来源改写为 human（R2），
        # doc 来源保留（人确认的是"这个读法"），原始来源全部留档
        out = dict(item)
        source = out.get("source")
        original_type = source.get("type") if isinstance(source, dict) else None
        if original_type in ("model", "derived", None):
            # 无源/模型/推导被确认：确认记录本身就是源（R1 无源即无信 → 确认即信源）
            out["source"] = {
                "type": "human",
                "ref": _confirm_ref(record["by"], at),
                "quote": (source.get("quote") if isinstance(source, dict) else None)
                         or item.get("statement") or pid,
            }
        out["state"] = "verified"
        out["confirmed_by"] = record["by"]
        out["confirmed_at"] = at
        if record.get("note"):
            out["confirmed_note"] = record["note"]
        confirmed.append(out)
        audit.append({
            "id": pid, "action": "approve", "by": record["by"], "at": at,
            "fingerprint": fp, "original_source_type": original_type,
        })

    return {
        "confirmed": confirmed,
        "rejected": rejected,
        "untouched": untouched,
        "stripped": stripped,
        "audit": audit,
        "errors": errors,
    }
