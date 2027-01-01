import type { LlmModelInfo, LlmReasoningEffortInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm';

export const CODEX_ACP_PROVIDER_ID = 'codex-acp';

export interface DiscoveredCatalog {
  models: LlmModelInfo[];
  effortsByModel: Map<string, { efforts: LlmReasoningEffortInfo[]; defaultEffort?: string }>;
  fetchedAt: number;
}

export interface ParseCatalogOptions {
  supportsImage?: boolean;
}

export interface AcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[] | Array<{ group?: string; options?: AcpConfigOptionValue[] }>;
}

export interface AcpSessionSetupPayload {
  configOptions?: AcpConfigOption[];
  models?: {
    currentModelId?: string;
    availableModels?: Array<{
      modelId?: string;
      id?: string;
      name?: string;
      description?: string;
      supportedReasoningEfforts?: Array<{ reasoningEffort?: string; id?: string; description?: string }>;
      defaultReasoningEffort?: string;
    }>;
  };
}

function flattenConfigOptions(
  options: AcpConfigOption['options'],
): AcpConfigOptionValue[] {
  if (!Array.isArray(options)) return [];
  const flat: AcpConfigOptionValue[] = [];
  for (const item of options) {
    if (item && typeof item === 'object' && 'value' in item && typeof item.value === 'string') {
      flat.push(item as AcpConfigOptionValue);
    } else if (item && typeof item === 'object' && 'options' in item && Array.isArray(item.options)) {
      for (const sub of item.options) {
        if (sub && typeof sub === 'object' && 'value' in sub && typeof sub.value === 'string') {
          flat.push(sub);
        }
      }
    }
  }
  return flat;
}

export function parseCatalogFromSessionSetup(
  payload: AcpSessionSetupPayload,
  options: ParseCatalogOptions = {},
): DiscoveredCatalog {
  const models: LlmModelInfo[] = [];
  const effortsByModel = new Map<string, { efforts: LlmReasoningEffortInfo[]; defaultEffort?: string }>();
  const inputModalities: readonly ('text' | 'image')[] = options.supportsImage === true ? ['text', 'image'] : ['text'];

  const configOptions = Array.isArray(payload.configOptions) ? payload.configOptions : [];
  const modelOption = configOptions.find((opt) => opt.id === 'model' || opt.category === 'model');
  const effortOption = configOptions.find(
    (opt) => opt.id === 'reasoning_effort' || opt.category === 'thought_level' || opt.id === 'thought_level',
  );

  const parsedEfforts: LlmReasoningEffortInfo[] = effortOption
    ? flattenConfigOptions(effortOption.options).map((o) => ({
        id: o.value,
        name: o.name ?? o.value,
        ...(o.description ? { description: o.description } : {}),
      }))
    : [];
  const defaultEffort = effortOption?.currentValue;

  if (modelOption) {
    for (const opt of flattenConfigOptions(modelOption.options)) {
      models.push({
        provider: CODEX_ACP_PROVIDER_ID,
        id: opt.value,
        name: opt.name ?? opt.value,
        ...(opt.description ? { description: opt.description } : {}),
        inputModalities,
      });
      if (parsedEfforts.length > 0) {
        effortsByModel.set(opt.value, { efforts: parsedEfforts, defaultEffort });
      }
    }
  }

  // Fallback / merge v1 `models.availableModels` if configOptions did not list models
  if (models.length === 0 && Array.isArray(payload.models?.availableModels)) {
    for (const m of payload.models.availableModels) {
      const id = m.modelId ?? m.id;
      if (!id) continue;
      models.push({
        provider: CODEX_ACP_PROVIDER_ID,
        id,
        name: m.name ?? id,
        ...(m.description ? { description: m.description } : {}),
        inputModalities,
      });
      if (Array.isArray(m.supportedReasoningEfforts) && m.supportedReasoningEfforts.length > 0) {
        const efforts = m.supportedReasoningEfforts
          .map((e) => {
            const eid = e.reasoningEffort ?? e.id;
            return eid ? { id: eid, name: eid, ...(e.description ? { description: e.description } : {}) } : null;
          })
          .filter((e): e is LlmReasoningEffortInfo => e !== null);
        if (efforts.length > 0) {
          effortsByModel.set(id, { efforts, defaultEffort: m.defaultReasoningEffort });
        }
      } else if (parsedEfforts.length > 0) {
        effortsByModel.set(id, { efforts: parsedEfforts, defaultEffort });
      }
    }
  }

  return {
    models,
    effortsByModel,
    fetchedAt: Date.now(),
  };
}

export function resolveModelFromCatalog(
  catalog: DiscoveredCatalog,
  modelId: string,
): LlmResolvedModelInfo {
  const base = catalog.models.find((m) => m.id === modelId) ?? {
    provider: CODEX_ACP_PROVIDER_ID,
    id: modelId,
    name: modelId,
    inputModalities: ['text'] as const,
  };
  const reasoning = catalog.effortsByModel.get(modelId);
  return {
    ...base,
    ...(reasoning ? { reasoning } : {}),
    systemPromptUpdate: 'in-history',
    toolUpdate: 'in-history',
  };
}
