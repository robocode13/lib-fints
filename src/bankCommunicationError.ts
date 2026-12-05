/**
 * The exchange with the bank failed: the request could not be sent, timed out, got a failing
 * HTTP status or an answer that cannot be read, or the bank's answer broke the protocol (for
 * example a continuation that never ends). The original error, if any, is in `cause`.
 *
 * A dialog turns this into a response with `success: false` and an `error`. Mistakes of the
 * caller (configuration, order of calls, invalid data) are not communication failures and
 * are thrown as plain errors.
 */
export class BankCommunicationError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = 'BankCommunicationError';
	}
}
