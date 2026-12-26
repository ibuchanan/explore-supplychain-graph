export function schemaType(schema, references, prefix) {
  const type = (value) => schemaType(value, references, prefix);
  if (schema.$ref) {
    const name = schema.$ref.slice(prefix.length);
    if (!schema.$ref.startsWith(prefix) || !Object.hasOwn(references, name))
      throw new Error(`Unknown schema: ${schema.$ref}`);
    return type(references[name]);
  }
  if (Object.hasOwn(schema, "const")) return JSON.stringify(schema.const);
  if (schema.oneOf) return schema.oneOf.map(type).join(" | ");
  if (schema.type === "null") return "null";
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  switch (schema.type) {
    case "string":
      return "string";
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "array": {
      const item = type(schema.items);
      const array = `Array<${item}>`;
      return schema.minItems
        ? `[${Array(schema.minItems).fill(item).join(", ")}, ...${array}]`
        : array;
    }
    case "object":
      return `{ ${Object.entries(schema.properties ?? {})
        .map(
          ([key, value]) =>
            `${JSON.stringify(key)}${schema.required?.includes(key) ? "" : "?"}: ${type(value)}`,
        )
        .join("; ")} }`;
    default:
      throw new Error(`Unsupported schema type: ${schema.type}`);
  }
}
