-- Migration: 20261201000001_fix_funding_backfill
-- Description: [PAY-06 follow-up]
--   Corrects the backfill in 20261130000001, which guessed instead of looking.
--
--   That migration split historical consultations with
--     grant  = LEAST(charged, 10000)
--     wallet = GREATEST(charged - 10000, 0)
--   on the reasoning that the grant is ₹100 and is spent first, so anything
--   beyond it must have been topped up.
--
--   It was not. Two accounts had been hand-granted ₹525 and ₹688 before the
--   cap in 20261125000002, and both spent past ₹100 out of that promotional
--   credit. wallets and wallet_transactions have never held a row, so nobody
--   has ever topped up at all.
--
--   The guess therefore attributed ₹30 and ₹57 of promotional credit to a
--   wallet that does not exist, and paid an advocate ₹1.15 against money the
--   platform never collected — the exact failure 20261130000001 set out to
--   fix, in the other direction.
--
--   The ledger is the evidence. A consultation was wallet-funded only if
--   charging it wrote a debit against a wallet; charge_consultation_credits
--   writes one every time it takes from a balance.
--
--   wallet_transactions.reference_id is a uuid, so it is compared to the
--   consultation id directly. Casting it to text, as the first draft did,
--   fails outright: there is no uuid = text operator.
-- Safe to re-run (idempotent).

-- ── 1. Anything with no wallet debit behind it was grant-funded ─────────────
UPDATE consultations c
   SET credits_from_grant_paise  = c.credits_charged_paise,
       credits_from_wallet_paise = 0
 WHERE c.credits_charged_paise IS NOT NULL
   AND COALESCE(c.credits_from_wallet_paise, 0) > 0
   AND NOT EXISTS (
         SELECT 1
           FROM wallet_transactions wt
          WHERE wt.reference_type = 'consultation'
            AND wt.reference_id   = c.id
            AND wt.type           = 'debit'
       );

-- ── 2. Earnings follow the corrected split ──────────────────────────────────
-- Nothing paid for with the grant earns anything, so these go back to zero.
-- payouts has never had a row, so no money has moved against the wrong figure.
UPDATE consultations
   SET lawyer_earnings = 0
 WHERE status = 'completed'
   AND payment_status = 'credits'
   AND COALESCE(credits_from_wallet_paise, 0) = 0
   AND COALESCE(lawyer_earnings, 0) <> 0;

-- ROLLBACK:
-- None. The previous values were a guess that credited money nobody paid.
