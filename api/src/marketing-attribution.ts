export type MarketingSource = "telegram_ads" | "adsgram";

export type MarketingStartAttribution = {
  campaign: string;
  source: MarketingSource;
};

export function parseMarketingStartParam(startParam: string): MarketingStartAttribution | null {
  if (typeof startParam !== "string" || !/^ads_[a-z0-9_-]{1,55}$/i.test(startParam)) {
    return null;
  }

  const campaign = startParam.toLowerCase();
  const source: MarketingSource = campaign.startsWith("ads_telegram_")
    ? "telegram_ads"
    : "adsgram";

  return { campaign, source };
}
