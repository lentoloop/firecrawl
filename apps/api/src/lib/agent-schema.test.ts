import { compileAgentSchema } from "./agent-schema";

describe("compileAgentSchema", () => {
  it("accepts decimal values that are exact multiples of multipleOf", () => {
    const validate = compileAgentSchema({
      type: "object",
      properties: { price: { type: "number", multipleOf: 0.01 } },
      required: ["price"],
      additionalProperties: false,
    });
    for (const price of [19.99, 19.98, 0.07, 1234.56, 111848.18, 1000000.19]) {
      expect(validate({ price })).toBe(true);
    }
    for (const price of [19.995, 19.991, 1.000000000001]) {
      expect(validate({ price })).toBe(false);
    }
  });

  it("checks multipleOf exactly for small and exponent-form values", () => {
    const validate = compileAgentSchema({
      type: "object",
      properties: { v: { type: "number", multipleOf: 0.000001 } },
    });
    expect(validate({ v: 10.000004 })).toBe(true);
    expect(validate({ v: 1e-7 })).toBe(false);
    expect(validate({ v: 3e21 })).toBe(true);
  });
});
