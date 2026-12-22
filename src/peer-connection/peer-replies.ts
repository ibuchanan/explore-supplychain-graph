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
