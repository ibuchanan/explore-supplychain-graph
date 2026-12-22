export const rejected = '{"outcome":"rejected"}';
export const notFound = {
  statusCode: 404,
  headers: { "Content-Type": ["text/plain"] },
  body: "Not found",
};
export const unavailable = {
  statusCode: 503,
  headers: { "Content-Type": ["text/plain"] },
  body: "Unavailable",
};

// JSON.parse alone loses duplicate members. Tokenize only after a successful parse.
export function uniqueMembers(body: string) {
  const objects: Set<string>[] = [];
  const tokens = body.matchAll(/"(?:\\[\s\S]|[^"\\])*"\s*:?|[{}]/g);
  for (const [token] of tokens) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1)) as string;
      const object = objects.at(-1);
      if (!object || object.has(key)) return false;
      object.add(key);
    }
  }
  return true;
}
