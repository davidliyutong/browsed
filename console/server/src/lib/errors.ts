// API errors matching docs/API.md error code table.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export const badRequest = (message: string) => new ApiError(400, "bad_request", message);
export const unauthorized = (message = "login required") => new ApiError(401, "unauthorized", message);
export const mfaRequired = () => new ApiError(401, "mfa_required", "two-factor verification required");
export const forbidden = (message = "permission denied") => new ApiError(403, "forbidden", message);
export const notFound = (what = "resource") => new ApiError(404, "not_found", `${what} not found`);
export const conflict = (code = "conflict", message?: string) => new ApiError(409, code, message);
export const payloadTooLarge = (message = "payload exceeds transfer quota") =>
  new ApiError(413, "payload_too_large", message);
export const notConfigured = (message: string) => new ApiError(503, "not_configured", message);
export const oidcError = (message: string) => new ApiError(502, "oidc_error", message);
export const runtimeError = (message: string) => new ApiError(502, "runtime_error", message);
