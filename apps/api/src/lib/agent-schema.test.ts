import { compileAgentSchema } from "./agent-schema";

describe("compileAgentSchema", () => {
  it("accepts decimal values that are exact multiples of multipleOf", () => {
    const validate = compileAgentSchema({
      type: "object",
      properties: { price: { type: "number", multipleOf: 0.01 } },
      required: ["price"],
      additionalProperties: false,
    });
    for (const price of [19.99, 19.98, 0.07, 1234.56]) {
      expect(validate({ price })).toBe(true);
    }
    expect(validate({ price: 19.995 })).toBe(false);
  });
});
