const test = require("node:test");
const assert = require("node:assert/strict");
const { validateInterpretation } = require("../.test-build/interpretation-validation.js");

test("accepts the requested free-form Persian interpretation without headings", () => {
  const output = "این غزل از گذراندن روزهای دشوار و نزدیک شدن روشنایی سخن می‌گوید. در مسیر نیتت، شتاب‌زدگی کمکی نمی‌کند؛ نشانه‌ها را با آرامش ببین و به تصمیمی که بر پایه آگاهی گرفته‌ای فرصت بده. امید داشته باش، اما نتیجه را قطعی ندان. گاهی پاسخ درست در صبر و روشن‌تر شدن شرایط آشکار می‌شود.";
  assert.equal(validateInterpretation(output), output);
});

test("accepts multi-line free-form prose", () => {
  const output = "این غزل از امید در دل دشواری‌ها می‌گوید.\nبهتر است با آرامش پیش بروی و برای روشن شدن مسیر فرصت بدهی.";
  assert.equal(validateInterpretation(output), output);
});

test("strips optional Markdown code fences", () => {
  const output = "```text\nاین غزل از امید و صبر می‌گوید و یادآوری می‌کند که برای دیدن نتیجه، باید به مسیر فرصت داد.\n```";
  assert.match(validateInterpretation(output) || "", /^این غزل/);
});

test("rejects empty, too-short, and excessively long output", () => {
  assert.equal(validateInterpretation("   "), null);
  assert.equal(validateInterpretation("فال خوب است."), null);
  assert.equal(validateInterpretation(Array(145).fill("واژه").join(" ")), null);
});
