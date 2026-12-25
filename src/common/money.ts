import { AppError } from './errors.js';

/**
 * Converts a decimal major-unit amount (e.g. 499, "499.50", 12.3)
 * into exact integer minor units (cents/paise) using string parsing
 * to avoid IEEE-754 floating-point drift.
 */
export function parseAmountToCents(value: number | string): bigint {
  const raw = typeof value === 'number' ? value.toString() : value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
    throw new AppError(400, 'VALIDATION_ERROR', `Invalid monetary amount: ${raw}`);
  }
  const [whole, frac = ''] = raw.split('.');
  const paddedFrac = frac.padEnd(2, '0');
  return BigInt(whole) * 100n + BigInt(paddedFrac);
}

/**
 * Formats integer minor units (e.g. 49950n or "49950") to major-unit number (499.5)
 * for API JSON compatibility where `total` is expected as a number.
 */
export function centsToMajorNumber(cents: bigint | string | number): number {
  const value = typeof cents === 'bigint' ? cents : BigInt(cents);
  return Number(value) / 100;
}
