"""R1~R5 收口（P0-1）：一个 `pass` 的 exec 不许绕过判定链收尾。

规则（质量底线 1，V3 方案 §七）：
    无 verified decide 断言背书的 pass，verdict 上限是 `inconclusive`。

为什么放在这里、为什么复用 irval：
    判定规则的真源是 irval（V-39 预期溯源 / V-15 无 decide 断言 / V-30/31 链路完整）。
    本模块**不做第二份规则实现**——规则两处实现就是下一次"宣称 v1.1、运行时旧校验"
    的起点。这里只做一件事：拿单源流水线跑一遍，`pass` 且校验不通过 → 改写为
    `inconclusive`，并把原因写进 `verdict_cap` 段（R3/R4 的落点）。

封顶的三种触发（都归结为"pass 无从背书"）：
    1. V-39：decide 断言引用的预期没有一条 verified（模型自己的推测不能替自己背书）；
    2. V-15：一条 decide 断言都没有——没有判据的"通过"只是观察；
    3. V-30/V-31 或未提供产物库：断言链不完整 / 看不到链路——"看不到"不等于"没问题"，
       保守封顶，理由如实写"缺什么"。

不封顶的两种情况：
    - verdict 不是 `pass`：fail/inconclusive 本来就不需要背书，改它才是越权；
    - `pass` 且判定链全绿：至少一条 decide 断言有 verified 预期背书，如实保留。

改写纪律：
    - `verdict_reason` 与 `inconclusive_kind` 一并补齐，报告层不读 verdict_cap 也能看懂；
    - 已封顶的 doc 再进来不重复封（幂等：verdict 已是 inconclusive，直接走"非 pass"分支）；
    - 原始结论保留在 `verdict_cap.original_verdict`，事后审计能看到"本来想报 pass"。
"""
from __future__ import annotations

from typing import Any, Iterable

from ..irval import Store, validate
from ..irval import errors as E

__all__ = ["cap_exec_verdict"]

from .contract import is_engine_exec, to_contract_exec

# 这些错误码 = "pass 无从背书"。S 层结构错误不在此列：结构坏了先修结构，
# 封顶一个结构非法的文档只会把真正的错误（schema）藏在 inconclusive 后面。
CAP_CODES = {
    "EXPECT_UNVERIFIED_PASS",     # V-39：decide 断言引用的预期未经确认（R3/R4）
    "SEM_NO_DECIDE_ASSERT",       # V-15：一条 decide 断言都没有
    "XREF_MISSING_TARGET",        # V-31：plan_ref / case_ref 取不到
    "XREF_VERSION_NOT_FOUND",     # V-31：引用的版本不存在
    "XREF_ASSERT_SOURCE_INVALID", # V-30：断言 source 引用格式/目标不存在
}


def _build_store(related_docs: Iterable[dict[str, Any]] | None) -> Store:
    store = Store()
    for doc in related_docs or []:
        if isinstance(doc, dict) and doc.get("id"):
            store.add(doc)
    return store


def cap_exec_verdict(exec_doc: dict[str, Any],
                     related_docs: Iterable[dict[str, Any]] | None = None, *,
                     project: str = "unknown",
                     module: str = "unknown",
                     case_ref: str | None = None) -> dict[str, Any]:
    """对一份 exec IR 应用 R1~R5 封顶。返回**新的 doc**（浅拷贝），不改入参。

    `related_docs` 是与本次执行同链路的产物：plan / case / test_point。
    不提供产物库时同样封顶——没有库就等于没有背书，"看不到"不等于"没问题"。

    P0-1d：引擎格式（`plan: {id, version}`）自动适配为契约格式再封顶——
    引擎跑出的 pass 从此走同一条判定链，不再因格式不相认而落进 no_store 兜底。
    适配是有损投影（执行细节按 exec_id 留在引擎原文档），封顶结论作用于投影后的
    契约文档；需要引擎字段（teardown/consistency 等）的读方继续读原文档。
    """
    if not isinstance(exec_doc, dict):
        raise TypeError("exec_doc 必须是对象")
    if exec_doc.get("type") != "exec" and not is_engine_exec(exec_doc):
        raise ValueError(f"只封顶 exec 产物，收到 type={exec_doc.get('type')!r}")
    if is_engine_exec(exec_doc):
        exec_doc = to_contract_exec(exec_doc, project=project, module=module,
                                    case_ref=case_ref)

    verdict = exec_doc.get("verdict")
    if verdict != "pass":
        # 非 pass 不需要背书；封顶它们是越权重写，不是安全加固。
        return dict(exec_doc)

    store = _build_store(related_docs)

    if len(store) == 0:
        return _cap(exec_doc, "no_store",
                    "未提供产物库（plan/case/test_point），pass 无从背书（R3/R4）；"
                    "提供同链路产物后重新提交，或补齐断言溯源")

    result = validate(exec_doc, store)
    if result.accepted:
        return dict(exec_doc)

    findings = result.findings or []
    cap_findings = [f for f in findings if getattr(f, "code", None) in CAP_CODES]
    if not cap_findings:
        # 其它错误（结构/语义）：不是封顶的职责，原样交回让调用方先修文档。
        # 封顶会把真正的 schema 错误藏起来——那才是更坏的"看起来对"。
        return dict(exec_doc)

    first = cap_findings[0]
    all_unverified = all(f.code == "EXPECT_UNVERIFIED_PASS" for f in cap_findings)
    rule = "V-39（R3/R4 一票通过制）" if all_unverified else "R1~R5（断言链背书缺失）"
    reason = (getattr(first, "message", "") or first.code) + f"（{rule}）"
    return _cap(exec_doc, "chain", reason)


def _cap(exec_doc: dict[str, Any], trigger: str, reason: str) -> dict[str, Any]:
    capped = dict(exec_doc)
    capped["verdict"] = "inconclusive"
    capped["inconclusive_kind"] = "unverified_expectation"
    capped["verdict_reason"] = reason
    capped["verdict_cap"] = {
        "ceiling": "inconclusive",
        "applied": True,
        "trigger": trigger,
        "reason": reason,
        "original_verdict": exec_doc.get("verdict"),
        # R3/R4：pass 至少需要一条 decide 断言的 expected 是 verified
    }
    return capped
