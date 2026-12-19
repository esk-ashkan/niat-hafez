const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getCanonicalPaymentAmount,
  isVerifiedBlupalInvoice,
} = require("../.test-build/payment-validation.js");

const creditPackages = {
  hafez_1: { amount_rial: 249000 },
  ai_1: { amount_rial: 490000 },
};
const subscriptionPackages = {
  subscription_daily_traditional: { amount_rial: 1990000 },
  subscription_daily_ai: { amount_rial: 3990000 },
  subscription_weekly_traditional: { amount_rial: 990000 },
  subscription_weekly_ai: { amount_rial: 1990000 },
};
const invoice = (amount) => ({
  success: true,
  invoice_id: 731,
  status: "PAID",
  amount,
  mode: "live",
});

test("webhook rejects a traditional credit payment whose stored amount differs from its package price", () => {
  const payment = { package_id: "hafez_1", amount_rial: 1000 };
  const expected = getCanonicalPaymentAmount(payment, creditPackages, subscriptionPackages);
  assert.equal(expected, null);
  assert.equal(isVerifiedBlupalInvoice(true, invoice(1000), 731, expected, "live"), false);
});

test("webhook rejects a subscription row whose stored amount differs from its plan price", () => {
  const payment = { plan: "daily", content_type: "ai", amount_rial: 1990000 };
  const expected = getCanonicalPaymentAmount(payment, creditPackages, subscriptionPackages);
  assert.equal(expected, null);
  assert.equal(isVerifiedBlupalInvoice(true, invoice(1990000), 731, expected, "live"), false);
});

test("webhook accepts a paid invoice matching the canonical package price", () => {
  const payment = { plan: "daily", content_type: "ai", amount_rial: 3990000 };
  const expected = getCanonicalPaymentAmount(payment, creditPackages, subscriptionPackages);
  assert.equal(expected, 3990000);
  assert.equal(isVerifiedBlupalInvoice(true, invoice(3990000), 731, expected, "live"), true);
});

test("reconciliation rejects a traditional credit payment with a tampered stored amount", () => {
  const payment = { package_id: "hafez_1", amount_rial: 249001 };
  const expected = getCanonicalPaymentAmount(payment, creditPackages, subscriptionPackages);
  assert.equal(expected, null);
  assert.equal(isVerifiedBlupalInvoice(true, invoice(249001), 731, expected, "live"), false);
});

test("reconciliation rejects a weekly AI subscription with a tampered stored amount", () => {
  const payment = { plan: "weekly", content_type: "ai", amount_rial: 990000 };
  const expected = getCanonicalPaymentAmount(payment, creditPackages, subscriptionPackages);
  assert.equal(expected, null);
  assert.equal(isVerifiedBlupalInvoice(true, invoice(990000), 731, expected, "live"), false);
});

test("reconciliation rejects a provider amount that differs from the canonical price", () => {
  const payment = { package_id: "ai_1", amount_rial: 490000 };
  const expected = getCanonicalPaymentAmount(payment, creditPackages, subscriptionPackages);
  assert.equal(isVerifiedBlupalInvoice(true, invoice(490001), 731, expected, "live"), false);
});
