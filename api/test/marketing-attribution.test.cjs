const test = require("node:test");
const assert = require("node:assert/strict");
const { parseMarketingStartParam } = require("../.test-build/marketing-attribution.js");

test("classifies official Telegram Ads campaign tags", () => {
  assert.deepEqual(
    parseMarketingStartParam("ads_telegram_iran_traditional"),
    { campaign: "ads_telegram_iran_traditional", source: "telegram_ads" }
  );
});

test("classifies legacy AdsGram campaign tags without changing their source", () => {
  assert.deepEqual(
    parseMarketingStartParam("ads_diaspora_ai"),
    { campaign: "ads_diaspora_ai", source: "adsgram" }
  );
});

test("normalizes campaign tags to lowercase", () => {
  assert.deepEqual(
    parseMarketingStartParam("ADS_TELEGRAM_DIASPORA_AI"),
    { campaign: "ads_telegram_diaspora_ai", source: "telegram_ads" }
  );
});

test("rejects parameters that do not use the ads campaign namespace", () => {
  assert.equal(parseMarketingStartParam("telegram_iran"), null);
  assert.equal(parseMarketingStartParam(""), null);
});

test("rejects malformed or overlong campaign tags", () => {
  assert.equal(parseMarketingStartParam("ads_"), null);
  assert.equal(parseMarketingStartParam("ads_campaign with spaces"), null);
  assert.equal(parseMarketingStartParam("ads_" + "a".repeat(56)), null);
});
