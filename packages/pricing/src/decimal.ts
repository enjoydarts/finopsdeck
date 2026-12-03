export interface Decimal {
  coefficient: bigint;
  scale: number;
}

function parse(value: string): Decimal {
  if (typeof value !== 'string' || value.length > 512 || !/^-?\d+(?:\.\d+)?$/.test(value)) {
    throw new RangeError('invalid_decimal');
  }
  const [whole, fraction = ''] = value.split('.');
  return { coefficient: BigInt(whole + fraction), scale: fraction.length };
}

function power(digits: number): bigint {
  return 10n ** BigInt(digits);
}

function format(coefficient: bigint, scale: number): string {
  if (coefficient === 0n) return '0';
  const sign = coefficient < 0n ? '-' : '';
  const digits = (coefficient < 0n ? -coefficient : coefficient).toString().padStart(scale + 1, '0');
  if (!scale) return sign + digits;
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return sign + digits.slice(0, -scale) + (fraction ? '.' + fraction : '');
}

function combine(left: string, right: string, sign: 1n | -1n): string {
  const a = parse(left);
  const b = parse(right);
  const scale = Math.max(a.scale, b.scale);
  return format(a.coefficient * power(scale - a.scale) + sign * b.coefficient * power(scale - b.scale), scale);
}

export const addDecimal = (left: string, right: string) => combine(left, right, 1n);
export const subtractDecimal = (left: string, right: string) => combine(left, right, -1n);

export function multiplyDecimal(left: string, right: string): string {
  const a = parse(left);
  const b = parse(right);
  return format(a.coefficient * b.coefficient, a.scale + b.scale);
}

export function divideDecimal(dividend: string, divisor: string, scale = 18): string {
  const a = parse(dividend);
  const b = parse(divisor);
  if (b.coefficient === 0n || !Number.isInteger(scale) || scale < 0 || scale > 36) throw new RangeError('invalid_ratio');
  const scaledNumerator = a.coefficient * power(b.scale + scale);
  const scaledDenominator = b.coefficient * power(a.scale);
  const negative = (scaledNumerator < 0n) !== (scaledDenominator < 0n);
  const numerator = scaledNumerator < 0n ? -scaledNumerator : scaledNumerator;
  const denominator = scaledDenominator < 0n ? -scaledDenominator : scaledDenominator;
  let result = numerator / denominator;
  const twiceRemainder = 2n * (numerator % denominator);
  if (twiceRemainder > denominator || (twiceRemainder === denominator && result % 2n !== 0n)) result++;
  return format(negative ? -result : result, scale);
}

export function shareBps(amount: string, weight: number): string {
  const a = parse(amount);
  return format(a.coefficient * BigInt(weight), a.scale + 4);
}

/** Preserve exact terminating fractions; round only a recurring forecast ratio, half to even. */
export function forecastRatio(amount: string, fullDays: number, elapsedDays: number, guardDigits = 0): string {
  const a = parse(amount);
  const product = a.coefficient * BigInt(fullDays);
  const denominator = BigInt(elapsedDays);
  const sign = product < 0n ? -1n : 1n;
  const numerator = product * sign;

  let whole = numerator / denominator;
  let remainder = numerator % denominator;
  let scale = a.scale;
  const targetScale = Math.max(18, scale + guardDigits);
  // A small-integer day count can only add a bounded number of digits to a terminating decimal.
  let reduced = denominator;
  function gcd(x: bigint, y: bigint): bigint { return y === 0n ? x : gcd(y, x % y); }
  reduced /= gcd(numerator, reduced);
  for (const factor of [2n, 5n]) while (reduced % factor === 0n) reduced /= factor;
  const terminating = reduced === 1n;
  while (remainder && (terminating || scale < targetScale)) {
    const digit = remainder * 10n;
    whole = whole * 10n + digit / denominator;
    remainder = digit % denominator;
    scale++;
  }
  if (2n * remainder > denominator || (2n * remainder === denominator && whole % 2n !== 0n)) whole++;
  return format(whole * sign, scale);
}

export { parse as parseDecimal, format as formatDecimal };
