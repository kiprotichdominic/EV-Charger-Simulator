// Payload validation against the official OCPP JSON schemas, the same files the Python `ocpp` package ships
// (copied by `npm run schemas`), checked the way that package checks them:
//   - every schema as Draft 4, the 2.x ones too (they say draft-06, but the package uses Draft4Validator);
//   - no format checks (the package passes no format checker, so date-time is not enforced);
//   - multipleOf with a tolerance, as the package parses 1.6's decimal fields with Decimal;
//   - a failed check maps to the same CallError code.
import type { ErrorObject, ValidateFunction } from "ajv";
import Ajv from "ajv-draft-04";

export type Version = "1.6" | "2.0.1" | "2.1";
export const SUBPROTOCOL: Record<Version, string> = { "1.6": "ocpp1.6", "2.0.1": "ocpp2.0.1", "2.1": "ocpp2.1" };

export const CALL = 2;
export const CALL_RESULT = 3;
export const CALL_ERROR = 4;

/** An OCPP error, sent back to the backend as a CallError, or raised when its reply breaks the schema. */
export class OcppError extends Error {
  constructor(
    readonly code: string,
    readonly description: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${(details.cause as string | undefined) ?? description}`);
    this.name = code;
  }
}

const DESCRIPTION: Record<string, string> = {
  NotImplemented: "Request Action is recognized but not supported by the receiver",
  NotSupported: "Requested Action is not known by receiver",
  InternalError: "An unexpected error occurred.",
  ProtocolError: "Payload for Action is incomplete",
  FormatViolation: "Payload for Action is syntactically incorrect or structure for Action",
  TypeConstraintViolation:
    "Payload for Action is syntactically correct but at least one of the fields violates data type constraints (e.g. \"somestring\": 12)",
};

export function ocppError(code: string, cause?: string): OcppError {
  return new OcppError(code, DESCRIPTION[code] ?? code, cause ? { cause } : {});
}

const LOADERS: Record<Version, () => Promise<{ default: Record<string, object> }>> = {
  "1.6": () => import("../schemas/v16"),
  "2.0.1": () => import("../schemas/v201"),
  "2.1": () => import("../schemas/v21"),
};

export class Validator {
  private ajv = new Ajv({
    strict: false, // the schemas carry javaType, $id, $comment and other keywords Draft 4 does not define
    validateFormats: false,
    validateSchema: false,
    addUsedSchema: false, // several 1.6 files share ids; each schema stands alone
    allErrors: false,
    multipleOfPrecision: 9,
  });
  private compiled = new Map<string, ValidateFunction>();
  /** Every action this version defines, in either direction. */
  readonly actions: Set<string>;

  constructor(
    readonly version: Version,
    private files: Record<string, object>,
  ) {
    this.actions = new Set(
      Object.keys(files)
        .map((path) => path.slice(path.lastIndexOf("/") + 1, -".json".length))
        .filter((name) => !name.endsWith("Response"))
        .map((name) => name.replace(/Request$/, "")),
    );
  }

  static async load(version: Version): Promise<Validator> {
    const mod = await LOADERS[version]();
    return new Validator(version, mod.default);
  }

  private schemaName(type: number, action: string): string {
    if (type === CALL_RESULT) return `${action}Response`;
    return this.version === "1.6" ? action : `${action}Request`;
  }

  private get(type: number, action: string): ValidateFunction {
    const name = this.schemaName(type, action);
    let fn = this.compiled.get(name);
    if (!fn) {
      const dir = { "1.6": "v16", "2.0.1": "v201", "2.1": "v21" }[this.version];
      const schema = this.files[`./${dir}/${name}.json`];
      if (!schema) throw ocppError("NotImplemented", `Failed to validate action: ${action}`);
      const { $schema: _, ...rest } = schema as Record<string, unknown>; // 2.x files name draft-06
      fn = this.ajv.compile(rest);
      this.compiled.set(name, fn);
    }
    return fn;
  }

  /** Throws the OcppError the backend would get when the payload breaks its schema. */
  check(type: typeof CALL | typeof CALL_RESULT, action: string, payload: unknown): void {
    const fn = this.get(type, action);
    if (fn(payload)) return;
    const e = (fn.errors ?? [])[0] as ErrorObject | undefined;
    const cause = e ? `${e.instancePath || "payload"} ${e.message ?? "is not valid"}`.trim() : "is not valid";
    switch (e?.keyword) {
      case "type":
      case "maxLength":
        throw ocppError("TypeConstraintViolation", cause);
      case "required":
        throw ocppError("ProtocolError", cause);
      case "additionalProperties":
        throw ocppError("FormatViolation", `${cause}: ${JSON.stringify(e.params)}`);
      default:
        throw ocppError("FormatViolation", `Payload for action '${action}' is not valid: ${cause}`);
    }
  }
}
