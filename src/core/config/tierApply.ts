/**
 * 把已选中的 provider 写进运行时配置，以及「手动指定供应商之后」的切档。
 *
 * 从 config.ts 拆出：档位路由和手动锁定是两套规则，混在加载函数里会把文件撑过行数上限。
 */
import { isImplemented, type Config, type ModelTier, type ProviderConfig } from "./types.ts";

/**
 * 把已选中的 provider 写进运行时字段。applyTier 与 switchProvider 共用，避免多处赋值漂移。
 *
 * 保持 serve 既有赋值语义：只写 modelTier / providerName / providerType / apiKey /
 * baseUrl / model / maxTokens / temperature / contextWindow / configuredContextWindow。
 * 不写 contextWindowSource（serve 的窗口来源由 env 探测另行维护），
 * 也没有 configuredContextWindowExplicit 这一字段。
 */
export function bindResolvedProvider(
  cfg: Config,
  provider: ProviderConfig,
  tier: ModelTier,
  model: string,
): void {
  cfg.modelTier = tier;
  cfg.providerName = provider.name;
  cfg.providerType = provider.type;
  cfg.apiKey = provider.apiKey;
  cfg.baseUrl = provider.baseUrl;
  cfg.model = model;
  // provider 没覆盖的项回落到全局默认，而不是沿用上一个 provider 的值
  cfg.maxTokens = provider.maxTokens ?? cfg.globalDefaults.maxTokens;
  cfg.temperature = provider.temperature ?? cfg.globalDefaults.temperature;
  cfg.contextWindow = provider.contextWindow ?? cfg.globalDefaults.contextWindow;
  cfg.configuredContextWindow = cfg.contextWindow;
}

/**
 * 用户已经手动指定供应商时，只改档位和该供应商自己的模型。
 *
 * 新档位有模型名就用它。没有（空字符串或缺失）则档位照改，模型保持当前值：
 * 换回路由表的另一家供应商会推翻用户刚做的选择；把模型清成空字符串则下一次请求必然失败。
 * 手动指定的供应商协议未接入时直接报错 —— 不降级到 default 路由的另一家供应商，
 * 降级会把会话拉到用户没选的那家。
 */
export function applyManualProviderTier(
  cfg: Config,
  tier: ModelTier,
): { ok: true; degraded: boolean; note?: string } | { ok: false; error: string } {
  const name = cfg.manualProvider ?? "";
  const target = cfg.providers.find((p) => p.name === name);
  if (!target) {
    return { ok: false, error: `手动指定的 provider "${name}" 不在 providers 列表中。` };
  }
  if (!isImplemented(target.type)) {
    return {
      ok: false,
      error:
        `手动指定的 provider "${target.name}" 声明为 ${target.type} 协议，但请求层尚未接入。` +
        `档位未改变，仍在使用 ${cfg.providerName}。`,
    };
  }
  const nextModel = target.models[tier];
  const hasModel = typeof nextModel === "string" && nextModel.length > 0;
  const model = hasModel ? nextModel : cfg.model;
  bindResolvedProvider(cfg, target, tier, model);
  if (!hasModel) {
    return {
      ok: true,
      degraded: false,
      note:
        `供应商 ${target.name} 没有配置 ${tier} 档模型，档位已改为 ${tier}，模型仍是 ${model || "（空）"}。`,
    };
  }
  return { ok: true, degraded: false };
}
