import type { ErrorBody } from './types';

/** Client-side codes used when the server did not send an `{ error: { code, message } }` body. */
export const CLIENT_ERROR_CODES = {
  network: 'network_error',
  badResponse: 'bad_response',
} as const;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly tokenSent: boolean;

  constructor(status: number, code: string, message: string, tokenSent = false) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.tokenSent = tokenSent;
  }
}

export function isErrorBody(value: unknown): value is ErrorBody {
  if (typeof value !== 'object' || value === null || !('error' in value)) return false;
  const err = value.error;
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof err.code === 'string' &&
    'message' in err &&
    typeof err.message === 'string'
  );
}
