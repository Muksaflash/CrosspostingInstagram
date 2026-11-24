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
  { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', reasoningEffort: 'medium' },
  { id: 'gpt-5.4', model: 'gpt-5.4', reasoningEffort: 'none' },
  { id: 'gpt-5.4-thinking', model: 'gpt-5.4', reasoningEffort: 'medium' },
  { id: 'gpt-5.2', model: 'gpt-5.2', reasoningEffort: 'none' },
  { id: 'gpt-5.2-thinking', model: 'gpt-5.2', reasoningEffort: 'medium' },
  // Preserve these models' API-default reasoning behavior.
  { id: 'gpt-5', model: 'gpt-5' },
  { id: 'gpt-5-mini', model: 'gpt-5-mini' },
  { id: 'gpt-5-nano', model: 'gpt-5-nano' },
];

export function resolveOpenAiModel(value?: string): ModelPreset {
  const id = value || DEFAULT_OPENAI_MODEL;
  const preset = OPENAI_MODEL_PRESETS.find(candidate => candidate.id === id);
  // A saved custom/snapshot ID is not silently replaced or rewritten.
  return preset || { id, model: id };
}

export function getOpenAiModelOptions(value: string | undefined, labels: Record<string, string>) {
  const selected = value || DEFAULT_OPENAI_MODEL;
  const ids = OPENAI_MODEL_PRESETS.map(preset => preset.id);
  if (!ids.includes(selected)) ids.push(selected);
  return ids.map(id => ({ value: id, label: labels[id] || id }));
}
