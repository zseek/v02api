function errorType(status: number) {
  switch (status) {
    case 401: return 'authentication_error'
    case 403: return 'permission_error'
    case 404: return 'not_found_error'
    case 429: return 'rate_limit_error'
    default: return status < 500 ? 'invalid_request_error' : 'api_error'
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string | null = null,
    readonly param: string | null = null,
    readonly type = errorType(status),
    readonly retryAfter?: string,
  ) {
    super(message)
  }

  payload() {
    return { error: { message: this.message, type: this.type, code: this.code, param: this.param } }
  }

  response() {
    return Response.json(this.payload(), {
      status: this.status,
      headers: this.retryAfter ? { 'Retry-After': this.retryAfter } : undefined,
    })
  }
}

export function asApiError(error: unknown) {
  return error instanceof ApiError ? error : new ApiError(500, 'Internal gateway error')
}

export function invalid(message: string, param: string) {
  return new ApiError(400, message, 'invalid_value', param)
}
