export type PaymentPackage = {
  amount_rial: number;
};

export type StoredPayment = {
  package_id?: unknown;
  plan?: unknown;
  content_type?: unknown;
  amount_rial?: unknown;
};

/**
 * Resolve the authoritative server-side price for a stored payment.
 * A database row is accepted only when its stored amount still matches
 * the package definition held by the Worker.
 */
export function getCanonicalPaymentAmount(
  payment: StoredPayment,
  creditPackages: Record<string, PaymentPackage>,
  subscriptionPackages: Record<string, PaymentPackage>
): number | null {
  let pkg: PaymentPackage | undefined;

  if (typeof payment.package_id === "string" && payment.package_id.length > 0) {
    pkg = creditPackages[payment.package_id];
  } else if (
    (payment.plan === "daily" || payment.plan === "weekly") &&
    (payment.content_type === "traditional" || payment.content_type === "ai")
  ) {
    const subscriptionId = `subscription_${payment.plan}_${payment.content_type}`;
    pkg = subscriptionPackages[subscriptionId];
  }

  if (!pkg || !Number.isSafeInteger(pkg.amount_rial) || pkg.amount_rial <= 0) {
    return null;
  }

  const storedAmount = Number(payment.amount_rial);
  if (!Number.isSafeInteger(storedAmount) || storedAmount !== pkg.amount_rial) {
    return null;
  }

  return pkg.amount_rial;
}

export type BlupalInvoiceVerification = {
  success?: unknown;
  invoice_id?: unknown;
  status?: unknown;
  amount?: unknown;
  mode?: unknown;
};

/**
 * Validate the provider response against the canonical package price,
 * not merely against the amount copied into the database row.
 */
export function isVerifiedBlupalInvoice(
  responseOk: boolean,
  invoice: BlupalInvoiceVerification,
  invoiceId: number,
  expectedAmount: number | null,
  expectedMode: string | undefined
): boolean {
  return Boolean(
    responseOk &&
    invoice.success === true &&
    Number(invoice.invoice_id) === invoiceId &&
    invoice.status === "PAID" &&
    expectedAmount !== null &&
    Number(invoice.amount) === expectedAmount &&
    typeof expectedMode === "string" &&
    expectedMode.length > 0 &&
    invoice.mode === expectedMode
  );
}
