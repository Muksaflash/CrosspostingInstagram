"use client";

import { DEFAULT_OPENAI_MODEL, getOpenAiModelOptions } from '@/lib/openaiModels';

export default function OpenAiModelSelect({ value, labels, onChange, className }: {
  value: string;
  labels: Record<string, string>;
  onChange: (value: string) => void;
  className?: string;
}) {
  return (
    <select aria-label="OpenAI Model" value={value || DEFAULT_OPENAI_MODEL}
      onChange={event => onChange(event.target.value)} className={className}>
      {getOpenAiModelOptions(value, labels).map(option => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  );
}
