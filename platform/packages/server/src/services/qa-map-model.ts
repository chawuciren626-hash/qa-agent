/**
 * P3 知识重构 · 定位候选链按栈解释（V3 §6.2 多技术栈适配表，纯函数，零依赖）。
 *
 * 候选链是自愈的物料：L1 失败 → L2 重识别换下一档候选。解释函数回答的是
 * "对这个元素、在这个栈上，L1 该按什么顺序试哪些候选"——不产出任何具体
 * 框架语法（getByTestId / resource-id 的拼写是执行侧 SDK 适配器的事），
 * 这里只定**顺序与适用性**。四栈的优先序是 V3 拍板的，不是猜的：
 *
 *   | 栈         | 定位候选链（优先序）                              | L1 SDK                |
 *   | Web        | testid → role → css → text → xpath               | Playwright            |
 *   | Android    | resource-id → accessibility → text → xpath       | uiautomator2/Appium   |
 *   | 小程序     | 页面路径 + 元素选择器（selector）                 | miniprogram-automator |
 *   | iOS(缓建)  | accessibility-id → label → predicate             | WDA（手工期不上）     |
 *
 * 独立零依赖文件的原因与 qa-defect-sweep 相同：验收测试以 strip-types 直连真源码，
 * 本件不 import 任何重依赖——四栈解释是纯逻辑，两条路径（可用/缓建）都可真测。
 */

/** 四栈词汇表（V3 DEC-12：iOS 一期缓建；DEC-13：小程序一期仅微信）。 */
export const MAP_STACKS = ["web", "android", "miniprogram", "ios"] as const;
export type MapStack = (typeof MAP_STACKS)[number];

/** 各栈 L1 SDK（执行侧适配器按此接线）；ios 缓建 = null，不是字符串——"没有"与"有但没配"要分得开。 */
export const STACK_L1_SDK: Record<MapStack, string | null> = {
  web: "playwright",
  android: "uiautomator2/appium",
  miniprogram: "miniprogram-automator",
  ios: null,
};

/** 候选 kind 全集（跨栈并集；每栈只认自己的子集，链里混入别栈的 kind 由解释函数按栈过滤）。 */
export const CHAIN_KINDS = [
  "testid", "role", "css", "text", "xpath",
  "resource-id", "accessibility", "accessibility-id", "label", "predicate",
  "selector",
] as const;
export type ChainKind = (typeof CHAIN_KINDS)[number];

/** 每栈的候选优先序（表的原样翻译；数组序 = rank 优先级，与链内 rank 字段共同决定试序）。 */
export const CHAIN_ORDER_BY_STACK: Record<MapStack, readonly ChainKind[]> = {
  web: ["testid", "role", "css", "text", "xpath"],
  android: ["resource-id", "accessibility", "text", "xpath"],
  miniprogram: ["selector"],
  ios: ["accessibility-id", "label", "predicate"],
};

/** 单个候选（链里的一个节点）。 */
export interface ChainCandidate {
  rank: number;
  kind: ChainKind;
  value: string;
  /** L2 重识别给出的置信度（0-1）；observed 候选可以没有。 */
  confidence?: number;
}

/** 解释结果：可用 = 有序候选 + SDK；不可用 = 如实的原因（不编造候选）。 */
export type L1Resolution =
  | {
      ok: true;
      stack: MapStack;
      sdk: string | null;
      /** 按栈优先序排好的 L1 候选（rank 升序；同 rank 保持链内原序）。 */
      candidates: Array<{ rank: number; kind: ChainKind; value: string; confidence?: number }>;
      /** 首选候选（候选[0] 的别名，调用方拿它直接试）。 */
      first: { rank: number; kind: ChainKind; value: string };
    }
  | {
      ok: false;
      stack: MapStack;
      reason: "stack_not_built" | "no_valid_candidates";
      /** 人类可读的说明（toast/报告直接用）。 */
      message: string;
    };

/**
 * 把一条候选链按栈解释成 L1 定位序。
 *
 * 规则（全部是口径，没有启发式）：
 * 1. 链里该栈不认的 kind 直接滤掉（跨栈复用链时安卓元素链里混进 css 是常态，不是错）；
 * 2. 排序 = 栈优先序为主、链内 rank 为辅——V3 表的顺序是拍的板，链内 rank 是探索时
 *    的观察序，两者冲突时听板的（表就是拍板的地方）；
 * 3. iOS 缓建：返回 stack_not_built（手工期不上，纳入执行记录与证据链——DEC-12），
 *    不返回空候选（"没建"与"没候选"是两件事，混在一起就是谎报）。
 */
export function resolveL1(stack: MapStack, chain: ChainCandidate[]): L1Resolution {
  if (stack === "ios") {
    return {
      ok: false,
      stack,
      reason: "stack_not_built",
      message: "iOS 自动化一期缓建（DEC-12）：手工执行纳入执行记录与证据链，Mac+WDA 资源到位再上。",
    };
  }
  const order = CHAIN_ORDER_BY_STACK[stack];
  const valid = chain
    .filter((c) => (order as readonly string[]).includes(c.kind) && typeof c.value === "string" && c.value !== "")
    .sort((a, b) => {
      const ka = order.indexOf(a.kind);
      const kb = order.indexOf(b.kind);
      if (ka !== kb) return ka - kb;
      return a.rank - b.rank;
    });
  if (!valid.length) {
    return {
      ok: false,
      stack,
      reason: "no_valid_candidates",
      message: `候选链里没有 ${stack} 栈可用的定位（可用 kind：${order.join(" → ")}）。`,
    };
  }
  const [first, ...rest] = valid.map((c) => ({ ...c })) as [ChainCandidate, ...ChainCandidate[]];
  return {
    ok: true,
    stack,
    sdk: STACK_L1_SDK[stack],
    candidates: [first, ...rest],
    first: { rank: first.rank, kind: first.kind, value: first.value },
  };
}

/**
 * attrs_snapshot 形状校验（三栈通用：锚邻居 / 行作用域 / 状态变体）。
 * 返回 null = 合法；返回字符串 = 人类可读的原因。宽松校验：字段缺失是"没观察"，
 * 不是错——快照是探索的产物，探索到哪写到哪；但**写了的必须是那个形状**。
 */
export function validateAttrsSnapshot(
  snapshot: unknown,
): null | string {
  if (snapshot === null || snapshot === undefined) return null; // 没观察 ≠ 错
  if (typeof snapshot !== "object" || Array.isArray(snapshot)) return "attrs_snapshot 必须是对象。";
  const s = snapshot as Record<string, unknown>;
  if (s.anchor !== undefined) {
    if (typeof s.anchor !== "object" || s.anchor === null || Array.isArray(s.anchor)) {
      return "attrs_snapshot.anchor（锚邻居）必须是对象。";
    }
    const anchor = s.anchor as Record<string, unknown>;
    if (anchor.neighbor !== undefined && typeof anchor.neighbor !== "string") {
      return "anchor.neighbor（邻居语义名）必须是字符串。";
    }
    if (anchor.direction !== undefined && !["before", "after", "inside"].includes(String(anchor.direction))) {
      return "anchor.direction 只能是 before / after / inside。";
    }
  }
  if (s.rowScope !== undefined) {
    if (typeof s.rowScope !== "object" || s.rowScope === null || Array.isArray(s.rowScope)) {
      return "attrs_snapshot.rowScope（行作用域）必须是对象。";
    }
    const rowScope = s.rowScope as Record<string, unknown>;
    if (rowScope.keyField !== undefined && typeof rowScope.keyField !== "string") {
      return "rowScope.keyField（行键字段）必须是字符串。";
    }
  }
  if (s.stateVariants !== undefined) {
    if (!Array.isArray(s.stateVariants)) return "attrs_snapshot.stateVariants（状态变体）必须是数组。";
    for (const v of s.stateVariants) {
      if (typeof v !== "object" || v === null || typeof (v as Record<string, unknown>).state !== "string") {
        return "stateVariants 每项必须含 state（字符串）。";
      }
    }
  }
  return null;
}
