// Payout rules: a marketer is paid once their PAYABLE balance reaches the minimum (smaller balances roll over to
// next month's run on the 5th), with tax withheld at PAYOUT_TAX_PERCENT. Bank details and tax IDs are sealed.
import { seal, unseal } from "../../lib/sealed";
import { type Env, whole } from "./commissions";

/** Smallest balance (Rupiah) paid out; less rolls over to the next monthly run. */
export const payoutMinimum = (env: Env = process.env) =>
  whole("PAYOUT_MINIMUM_IDR", 50_000, 0, 10_000_000, env);
/** Tax withheld from each payout. 0 until the accountant confirms the rate and rules. */
export const payoutTaxPercent = (env: Env = process.env) =>
  whole("PAYOUT_TAX_PERCENT", 0, 0, 50, env);

/** What paying out `gross` now means: tax withheld (rounded down), the net transfer, and whether it's due. */
export function payoutQuote(gross: number) {
  const taxPercent = payoutTaxPercent();
  const tax = Math.floor((gross * taxPercent) / 100);
  const minimum = payoutMinimum();
  return { gross, taxPercent, tax, net: gross - tax, minimum, due: gross > 0 && gross >= minimum };
}

// Spelled out inline (no named alias in signatures) so the published API types stay self-contained.
// nik: Indonesian ID number, 16 digits; npwp: tax ID, 15 or 16 digits.
export const sealDetails = (d: {
  bankName: string;
  accountNumber: string;
  accountName: string;
  nik: string | null;
  npwp: string | null;
}) => seal(d);
type PayoutDetails = Parameters<typeof sealDetails>[0];

/** The marketer's own details, decrypted: for the marketer and admins only. */
export function payoutDetails(m: { payoutDetails: string | null }): {
  bankName: string;
  accountNumber: string;
  accountName: string;
  nik: string | null;
  npwp: string | null;
} | null {
  if (!m.payoutDetails) return null;
  try {
    return unseal<PayoutDetails>(m.payoutDetails);
  } catch (e) {
    // A wrong or rotated key: treat as missing rather than failing the whole page; the marketer can re-enter.
    console.error(`[payouts] can't decrypt payout details: ${(e as Error).message}`);
    return null;
  }
}

const tail = (digits: string) => `•••• ${digits.slice(-4)}`;

/** For lists: enough to recognise the account, not to use it. */
export function maskedDetails(m: { payoutDetails: string | null }) {
  const d = payoutDetails(m);
  return d
    ? {
        bankName: d.bankName,
        accountNumber: tail(d.accountNumber),
        accountName: d.accountName,
        nik: d.nik ? tail(d.nik) : null,
        npwp: d.npwp ? tail(d.npwp) : null,
      }
    : null;
}
