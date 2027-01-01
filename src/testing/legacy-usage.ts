/** Customer charges carried by older reports, messages and gateway responses. */
export const legacyCharges = Object.fromEntries(
  Object.entries({ InputCharge: 0.001, OutputCharge: 0.0015, Charge: 0.0025, Billed: 0.1 })
    .map(([kind, amount]) => [`veryfront${kind}Usd`, amount]),
);

export const legacyChargeStrings = Object.fromEntries(
  Object.entries(legacyCharges).map(([key, value]) => [key, String(value)]),
);
