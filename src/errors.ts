/**
 * Machine-readable error codes emitted by `DpiHeaderError`.
 */
export type DpiHeaderErrorCode =
  | "INVALID_PNG"
  | "INVALID_JPEG"
  | "UNSUPPORTED_FORMAT"
  | "CORRUPT_IMAGE";

/**
 * Validates that `dpi` is a finite positive number; throws `RangeError` otherwise.
 */
export function assertValidDpi(dpi: number): void {
  if (typeof dpi !== "number" || !Number.isFinite(dpi) || dpi <= 0) {
    throw new RangeError(`Invalid DPI value: ${String(dpi)} (expected a finite positive number)`);
  }
}

/**
 * Structured error thrown when an input byte stream has an invalid signature,
 * an unsupported container format, or truncated/malformed binary segments.
 */
export class DpiHeaderError extends Error {
  readonly code: DpiHeaderErrorCode;

  constructor(code: DpiHeaderErrorCode, message: string) {
    super(message);
    this.name = "DpiHeaderError";
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
