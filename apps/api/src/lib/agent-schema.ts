import Ajv from "ajv";
import Ajv2019 from "ajv/dist/2019";
import Ajv2020 from "ajv/dist/2020";
import AjvDraft04 from "ajv-draft-04";
import addFormats from "ajv-formats";
import type { AgentRequest } from "../controllers/v2/types";

type Decimal = { digits: bigint; scale: number };

// The shortest decimal that round-trips to the number, as digits * 10^-scale.
function toDecimal(value: number): Decimal | null {
  if (!Number.isFinite(value)) return null;
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value));
  if (!match) return null;
  const [, sign, whole, fraction = "", exponent = "0"] = match;
  const scale = fraction.length - Number(exponent);
  const digits = BigInt(sign + whole + fraction);
  return scale >= 0
    ? { digits, scale }
    : { digits: digits * 10n ** BigInt(-scale), scale: 0 };
}

/** Whether `value` is an exact multiple of `multiple` in decimal arithmetic. */
function isDecimalMultiple(value: number, multiple: number): boolean {
  const a = toDecimal(value);
  const b = toDecimal(multiple);
  if (!a || !b || b.digits <= 0n) return false;
  const scale = Math.max(a.scale, b.scale);
  const numerator = a.digits * 10n ** BigInt(scale - a.scale);
  const divisor = b.digits * 10n ** BigInt(scale - b.scale);
  return numerator % divisor === 0n;
}

// Keep each caller's schema and $id out of other runs' validator caches.
export function compileAgentSchema(
  schema: NonNullable<AgentRequest["schema"]>,
) {
  const dialect = schema.$schema;
  const Validator =
    dialect === "http://json-schema.org/draft-04/schema#"
      ? AjvDraft04
      : dialect === "http://json-schema.org/draft-07/schema#"
        ? Ajv
        : dialect === "https://json-schema.org/draft/2019-09/schema"
          ? Ajv2019
          : Ajv2020;
  const ajv = new Validator({ strict: false, ownProperties: true });
  addFormats(ajv);
  // Ajv divides floats, which misjudges decimals such as 111848.18 for
  // multipleOf 0.01. Compare the numbers' exact decimal forms instead.
  ajv.removeKeyword("multipleOf");
  ajv.addKeyword({
    keyword: "multipleOf",
    type: "number",
    schemaType: "number",
    validate: (multiple: number, data: number) =>
      isDecimalMultiple(data, multiple),
  });
  const validate = ajv.compile(schema);
  if ("$async" in validate) {
    throw new Error("Async validation is unsupported");
  }
  return validate;
}
