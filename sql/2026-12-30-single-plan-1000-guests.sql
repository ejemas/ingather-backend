-- Ingather update, 30 Dec 2026: Single event and HQ Event city plans now cover 1,000 guests (was 500).
-- Gives the new limit to pages that already have one of these plans. No limit is ever lowered.
-- Run this AFTER 2026-12-23-plans-payments.sql. Safe to run more than once.
UPDATE billing_event_plans
   SET guest_limit = 1000, updated_at = NOW()
 WHERE plan IN ('single', 'hq_event') AND guest_limit = 500;
