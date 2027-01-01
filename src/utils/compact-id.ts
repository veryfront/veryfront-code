/**
 * Decode a full 128-bit ID written as 25 base36 digits into its UUID form.
 * The caller checks the digits. Returns undefined for a number above 128 bits.
 */
export function decodeCompactId(digits: string): string | undefined {
  let n = 0n;
  for (const digit of digits) n = n * 36n + BigInt(parseInt(digit, 36));
  const hex = BigInt.prototype.toString.call(n, 16).padStart(32, "0");
  if (hex.length !== 32) return undefined;
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)]
    .join("-");
}
