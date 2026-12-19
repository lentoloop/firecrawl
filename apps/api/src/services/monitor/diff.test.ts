import { computeDiff } from "./diff";

it("compares nested fields and ignores unrelated markdown in JSON-only mode", () => {
  const previous = { markdown: "old", json: { plans: [{ price: 15 }] } };
  const current = { markdown: "new", json: { plans: [{ price: 18 }] } };
  const modes = { markdown: false, json: true };
  expect(
    computeDiff(previous, { ...previous, markdown: "new" }, modes),
  ).toBeNull();
  const json = { "plans[0].price": { previous: 15, current: 18 } };
  expect(computeDiff(previous, current, modes)).toEqual({ json });
  expect(computeDiff(previous, current, { ...modes, markdown: true })).toEqual({
    json,
    text: expect.stringContaining("--- previous\n+++ current\n"),
  });
});
