-- Allow official Telegram Ads campaign attribution while preserving existing AdsGram rows.
-- Additive and safe to re-run; no existing attribution data is rewritten.

alter table public.marketing_attributions
  drop constraint if exists marketing_attributions_source_check;

alter table public.marketing_attributions
  add constraint marketing_attributions_source_check
  check (source in ('adsgram', 'telegram_ads'));
