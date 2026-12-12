import Ajv from "ajv";
import Ajv2019 from "ajv/dist/2019";
import Ajv2020 from "ajv/dist/2020";
import AjvDraft04 from "ajv-draft-04";
import addFormats from "ajv-formats";
import type { AgentRequest } from "../controllers/v2/types";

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
  const ajv = new Validator({
    strict: false,
    ownProperties: true,
    // Floating-point division would reject exact decimals such as 19.99 for
    // multipleOf 0.01.
    multipleOfPrecision: 9,
  });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  if ("$async" in validate) {
    throw new Error("Async validation is unsupported");
  }
  return validate;
}
