/**
 * Why a response failed on this side of the bank connection: the exchange broke down or the
 * bank's answer could not be processed. `cause` is the original error.
 */
export interface ResponseError {
	message: string;
	cause?: unknown;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function toResponseError(error: unknown): ResponseError {
	return { message: errorMessage(error), cause: error };
}
