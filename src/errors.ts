import { RequestError } from "@agentclientprotocol/sdk";
import { DeliveryUnknownError, SdkError } from "@koma-community/sdk";

export interface ErrorContext {
  sessionId?: string;
}

/**
 * Converts Koma SDK errors and unknown exceptions into ACP JSON-RPC errors.
 */
export function toAcpError(error: unknown, context?: ErrorContext): RequestError {
  if (error instanceof RequestError) {
    return error;
  }

  if (error instanceof SdkError) {
    const data: Record<string, unknown> = {
      komaCode: error.code,
      delivery: error.delivery,
    };
    if (error.reason !== undefined) data.reason = error.reason;
    if (error.method !== undefined) data.method = error.method;
    if (error.requestId !== undefined) data.requestId = error.requestId;
    if (error.written !== undefined) data.written = error.written;
    if (error instanceof DeliveryUnknownError) {
      if (error.sessionId !== undefined) data.sessionId = error.sessionId;
      if (error.turnId !== undefined) data.turnId = error.turnId;
    }

    switch (error.code) {
      case "not_found":
        if (context?.sessionId) {
          return RequestError.sessionNotFound(context.sessionId);
        }
        return RequestError.resourceNotFound();

      case "invalid_input":
      case "invalid_request":
        return RequestError.invalidParams(data, error.message);

      case "unsupported_method":
      case "unsupported_feature":
        return RequestError.methodNotFound(error.method ?? error.message);

      case "invalid_state":
        return RequestError.invalidRequest(data, error.message);

      default:
        return RequestError.internalError(data, error.message);
    }
  }

  if (error instanceof Error) {
    return RequestError.internalError(undefined, error.message);
  }

  return RequestError.internalError(undefined, String(error));
}
