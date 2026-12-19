export type InterpretationProvider = "groq" | "cantrustai";
export type InterpretationProviderSlot =
  | "groq_primary"
  | "cantrustai_primary"
  | "groq_secondary"
  | "cantrustai_secondary";

export type InterpretationProviderConfig = {
  slot: InterpretationProviderSlot;
  provider: InterpretationProvider;
  apiKey: string;
  model: "openai/gpt-6-luna";
  endpoint: string;
};

export type InterpretationProviderEnv = {
  GROQ_API_KEY?: string;
  GROQ_API_KEY_2?: string;
  CANTRUSTAI_API_KEY?: string;
  CANTRUSTAI_API_KEY_2?: string;
};

const MODEL = "openai/gpt-6-luna";

export function getInterpretationProviders(
  env: InterpretationProviderEnv
): InterpretationProviderConfig[] {
  const providers: InterpretationProviderConfig[] = [];

  if (env.GROQ_API_KEY) {
    providers.push({
      slot: "groq_primary",
      provider: "groq",
      apiKey: env.GROQ_API_KEY,
      model: MODEL,
      endpoint: "https://api.groq.com/openai/v1/chat/completions",
    });
  }

  if (env.CANTRUSTAI_API_KEY) {
    providers.push({
      slot: "cantrustai_primary",
      provider: "cantrustai",
      apiKey: env.CANTRUSTAI_API_KEY,
      model: MODEL,
      endpoint: "https://api.cantrustai.xyz/v1/chat/completions",
    });
  }

  if (env.GROQ_API_KEY_2) {
    providers.push({
      slot: "groq_secondary",
      provider: "groq",
      apiKey: env.GROQ_API_KEY_2,
      model: MODEL,
      endpoint: "https://api.groq.com/openai/v1/chat/completions",
    });
  }

  if (env.CANTRUSTAI_API_KEY_2) {
    providers.push({
      slot: "cantrustai_secondary",
      provider: "cantrustai",
      apiKey: env.CANTRUSTAI_API_KEY_2,
      model: MODEL,
      endpoint: "https://api.cantrustai.xyz/v1/chat/completions",
    });
  }

  return providers;
}
