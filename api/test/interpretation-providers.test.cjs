const test = require("node:test");
const assert = require("node:assert/strict");
const { getInterpretationProviders } = require("../.test-build/interpretation-providers.js");

test("uses all four providers in the requested fallback order and model", () => {
  const providers = getInterpretationProviders({
    GROQ_API_KEY: "groq-1",
    CANTRUSTAI_API_KEY: "cantrust-1",
    GROQ_API_KEY_2: "groq-2",
    CANTRUSTAI_API_KEY_2: "cantrust-2",
  });

  assert.deepEqual(providers.map((item) => item.slot), [
    "groq_primary",
    "cantrustai_primary",
    "groq_secondary",
    "cantrustai_secondary",
  ]);
  assert.deepEqual(providers.map((item) => item.apiKey), [
    "groq-1",
    "cantrust-1",
    "groq-2",
    "cantrust-2",
  ]);
  assert.ok(providers.every((item) => item.model === "openai/gpt-6-luna"));
  assert.equal(providers[0].endpoint, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(providers[1].endpoint, "https://api.cantrustai.xyz/v1/chat/completions");
});

test("skips missing keys without changing the order of configured providers", () => {
  const providers = getInterpretationProviders({
    CANTRUSTAI_API_KEY: "cantrust-1",
    CANTRUSTAI_API_KEY_2: "cantrust-2",
  });

  assert.deepEqual(providers.map((item) => item.slot), [
    "cantrustai_primary",
    "cantrustai_secondary",
  ]);
});

test("returns an empty provider chain when no keys are configured", () => {
  assert.deepEqual(getInterpretationProviders({}), []);
});
