import { createTwoFilesPatch } from "diff";
import parseDiff from "parse-diff";
import type { StrictJsonValue } from "../../lib/json-types";

type Snapshot = { markdown: string; json?: StrictJsonValue };

function fields(
  previous: StrictJsonValue | undefined,
  current: StrictJsonValue | undefined,
) {
  const changes = new Map<
    string,
    { previous: StrictJsonValue; current: StrictJsonValue }
  >();
  function visit(
    before: StrictJsonValue | undefined,
    after: StrictJsonValue | undefined,
    path: string,
  ) {
    if (before === after) {
      return;
    }
    if (Array.isArray(before) && Array.isArray(after)) {
      for (let i = 0; i < Math.max(before.length, after.length); i++) {
        visit(before[i], after[i], `${path}[${i}]`);
      }
    } else if (
      before &&
      after &&
      typeof before === "object" &&
      typeof after === "object" &&
      !Array.isArray(before) &&
      !Array.isArray(after)
    ) {
      for (const key of new Set([
        ...Object.keys(before),
        ...Object.keys(after),
      ])) {
        visit(
          Object.hasOwn(before, key) ? before[key] : undefined,
          Object.hasOwn(after, key) ? after[key] : undefined,
          path ? path + "." + key : key,
        );
      }
    } else {
      changes.set(path || "$", {
        previous: before ?? null,
        current: after ?? null,
      });
    }
  }
  visit(previous, current, "");
  return Object.fromEntries(changes);
}

export function computeDiff(
  before: Snapshot,
  after: Snapshot,
  modes: { markdown: boolean; json: boolean },
) {
  const changed = modes.markdown && before.markdown !== after.markdown;
  const json = modes.json ? fields(before.json, after.json) : undefined;
  if (!changed && (!json || !Object.keys(json).length)) {
    return null;
  }
  if (!modes.markdown) {
    return { json };
  }
  const patch = createTwoFilesPatch(
    "previous",
    "current",
    before.markdown,
    after.markdown,
    undefined,
    undefined,
    { timeout: 1000 },
  );
  if (!patch) {
    throw new Error("Monitor diff timed out");
  }
  const text = patch.replace(/^=+\n/, "");
  return { text, json: json ?? { files: parseDiff(text) } };
}
