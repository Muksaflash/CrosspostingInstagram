// Text-adaptation presets. IDs are persisted in OPENAI_MODEL; API parameters
// are resolved separately. Keep legacy IDs so saved settings need no migration.
export const DEFAULT_OPENAI_MODEL = 'gpt-6.1-terra';

type ModelPreset = {
  id: string;
  model: string;
  reasoningEffort?: 'none' | 'medium';
};

export const OPENAI_MODEL_PRESETS: readonly ModelPreset[] = [
  { id: 'gpt-6.1-terra', model: 'gpt-6.1-terra', reasoningEffort: 'none' },
  { id: 'gpt-6-luna', model: 'gpt-6-luna', reasoningEffort: 'none' },
  { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
];

// Hidden legacy/retiring lookup used only when resolving saved model IDs.
const LEGACY_OPENAI_MODEL_PRESETS: Record<string, ModelPreset> = {
  // Active prior-gen / alias IDs stay mapped cleanly.
  'gpt-6.1-sol': { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', reasoningEffort: 'medium' },
  'gpt-5.4': { id: 'gpt-5.4', model: 'gpt-5.4', reasoningEffort: 'none' },
  'gpt-5.4-thinking': { id: 'gpt-5.4-thinking', model: 'gpt-5.4', reasoningEffort: 'medium' },
  'gpt-5.2': { id: 'gpt-5.2', model: 'gpt-5.2', reasoningEffort: 'none' },
  'gpt-5.2-thinking': { id: 'gpt-5.2-thinking', model: 'gpt-5.2', reasoningEffort: 'medium' },
  // Retiring Dec 11, 2026 IDs route automatically to OpenAI's official replacements.
  'gpt-5': { id: 'gpt-5', model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
  'gpt-5-mini': { id: 'gpt-5-mini', model: 'gpt-6.1-terra', reasoningEffort: 'none' },
  'gpt-5-nano': { id: 'gpt-5-nano', model: 'gpt-6-luna', reasoningEffort: 'none' },
};

export function resolveOpenAiModel(value?: string): ModelPreset {
  const id = value || DEFAULT_OPENAI_MODEL;
  const preset =
    OPENAI_MODEL_PRESETS.find(candidate => candidate.id === id) ??
    (Object.hasOwn(LEGACY_OPENAI_MODEL_PRESETS, id) ? LEGACY_OPENAI_MODEL_PRESETS[id] : undefined);
  // A saved custom/snapshot ID is not silently replaced or rewritten.
  return preset || { id, model: id };
}

export function getOpenAiModelOptions(value: string | undefined, labels: Record<string, string>) {
  const selected = value || DEFAULT_OPENAI_MODEL;
  const ids = OPENAI_MODEL_PRESETS.map(preset => preset.id);
  if (!ids.includes(selected)) ids.push(selected);
  return ids.map(id => ({ value: id, label: labels[id] || id }));
}
