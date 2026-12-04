import { DEFAULT_LLM_MODELS } from '../core/llm-config';
import type { LLMProvider } from '../core/llm-types';

// The local wizard works before an account is connected. Suggestions use PiPi's
// existing model defaults; the editable field also accepts other provider IDs.
export const SETUP_MODEL_SUGGESTIONS: Record<LLMProvider, readonly string[]> = {
    ...DEFAULT_LLM_MODELS,
    openrouter: [...DEFAULT_LLM_MODELS.openrouter, 'openai/gpt-4.1-mini', 'openai/gpt-4.1'],
};
