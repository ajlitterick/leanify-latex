// Typed errors for control flow (avoiding string-matching on error messages).

export class CancelledError extends Error {
  constructor(message = "cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

export const isCancelled = (err: unknown): boolean => err instanceof CancelledError;
export const isAuthError = (err: unknown): boolean => err instanceof AuthError;
