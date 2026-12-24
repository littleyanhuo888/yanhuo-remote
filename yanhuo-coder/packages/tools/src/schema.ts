export type JsonSchemaObject = Record<string, unknown>;

export interface SchemaValidationIssue {
  path: string;
  message: string;
}

export class ToolInputValidationError extends Error {
  readonly issues: SchemaValidationIssue[];

  constructor(toolName: string, issues: SchemaValidationIssue[]) {
    super(`invalid input for ${toolName}: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`);
    this.name = "ToolInputValidationError";
    this.issues = issues;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (!isPlainObject(value)) return String(value);
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function typeMatches(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function schemaTypes(schema: JsonSchemaObject): string[] {
  const raw = schema.type;
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
  if (schema.properties !== undefined || schema.required !== undefined) return ["object"];
  if (schema.items !== undefined) return ["array"];
  return [];
}

function formatPath(base: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

function validateEnum(value: unknown, schema: JsonSchemaObject, path: string, issues: SchemaValidationIssue[]): void {
  if (!Array.isArray(schema.enum)) return;
  const actual = canonicalJson(value);
  if (!schema.enum.some((item) => canonicalJson(item) === actual)) {
    issues.push({ path, message: `must be one of ${schema.enum.map((item) => JSON.stringify(item)).join(", ")}` });
  }
}

function validateNumber(value: number, schema: JsonSchemaObject, path: string, issues: SchemaValidationIssue[]): void {
  if (typeof schema.minimum === "number" && value < schema.minimum) {
    issues.push({ path, message: `must be >= ${schema.minimum}` });
  }
  if (typeof schema.maximum === "number" && value > schema.maximum) {
    issues.push({ path, message: `must be <= ${schema.maximum}` });
  }
  if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
    issues.push({ path, message: `must be > ${schema.exclusiveMinimum}` });
  }
  if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
    issues.push({ path, message: `must be < ${schema.exclusiveMaximum}` });
  }
}

function validateString(value: string, schema: JsonSchemaObject, path: string, issues: SchemaValidationIssue[]): void {
  if (typeof schema.minLength === "number" && value.length < schema.minLength) {
    issues.push({ path, message: `must contain at least ${schema.minLength} characters` });
  }
  if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
    issues.push({ path, message: `must contain at most ${schema.maxLength} characters` });
  }
  if (typeof schema.pattern === "string") {
    try {
      if (!new RegExp(schema.pattern).test(value)) issues.push({ path, message: `must match pattern ${schema.pattern}` });
    } catch {
      issues.push({ path, message: `schema pattern is invalid: ${schema.pattern}` });
    }
  }
}

function validateArray(value: unknown[], schema: JsonSchemaObject, path: string, issues: SchemaValidationIssue[]): void {
  if (typeof schema.minItems === "number" && value.length < schema.minItems) {
    issues.push({ path, message: `must contain at least ${schema.minItems} items` });
  }
  if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
    issues.push({ path, message: `must contain at most ${schema.maxItems} items` });
  }
  if (schema.uniqueItems === true) {
    const seen = new Set<string>();
    for (const item of value) {
      const key = canonicalJson(item);
      if (seen.has(key)) {
        issues.push({ path, message: "must not contain duplicate items" });
        break;
      }
      seen.add(key);
    }
  }
  const items = schema.items;
  if (isPlainObject(items)) {
    value.forEach((item, index) => validateValue(item, items, `${path}[${index}]`, issues));
  } else if (Array.isArray(items)) {
    for (let index = 0; index < Math.min(value.length, items.length); index++) {
      const itemSchema = items[index];
      if (isPlainObject(itemSchema)) validateValue(value[index], itemSchema, `${path}[${index}]`, issues);
    }
  }
}

function validateObject(value: Record<string, unknown>, schema: JsonSchemaObject, path: string, issues: SchemaValidationIssue[]): void {
  const required = Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === "string") : [];
  for (const key of required) {
    if (!(key in value) || value[key] === undefined) issues.push({ path: formatPath(path, key), message: "is required" });
  }

  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  for (const [key, propertySchema] of Object.entries(properties)) {
    if (value[key] !== undefined && isPlainObject(propertySchema)) {
      validateValue(value[key], propertySchema, formatPath(path, key), issues);
    }
  }

  const additional = schema.additionalProperties;
  for (const key of Object.keys(value)) {
    if (key in properties) continue;
    if (additional === false) {
      issues.push({ path: formatPath(path, key), message: "is not an allowed property" });
    } else if (isPlainObject(additional)) {
      validateValue(value[key], additional, formatPath(path, key), issues);
    }
  }
}

function validateValue(value: unknown, schema: JsonSchemaObject, path: string, issues: SchemaValidationIssue[]): void {
  const types = schemaTypes(schema);
  if (types.length > 0 && !types.some((expected) => typeMatches(value, expected))) {
    issues.push({ path, message: `expected ${types.join(" or ")}, got ${typeOf(value)}` });
    return;
  }
  validateEnum(value, schema, path, issues);
  if (typeof value === "number" && Number.isFinite(value)) validateNumber(value, schema, path, issues);
  if (typeof value === "string") validateString(value, schema, path, issues);
  if (Array.isArray(value)) validateArray(value, schema, path, issues);
  if (isPlainObject(value)) validateObject(value, schema, path, issues);
}

export function validateToolInput(input: Record<string, unknown>, schema: JsonSchemaObject, toolName: string): void {
  const issues: SchemaValidationIssue[] = [];
  if (!isPlainObject(input)) {
    issues.push({ path: "$", message: `expected object, got ${typeOf(input)}` });
  } else {
    validateValue(input, isPlainObject(schema) ? schema : { type: "object" }, "$", issues);
  }
  if (issues.length > 0) throw new ToolInputValidationError(toolName, issues);
}
