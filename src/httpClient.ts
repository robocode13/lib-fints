import { BankCommunicationError } from './bankCommunicationError.js';
import { type CustomerMessage, type CustomerOrderMessage, Message } from './message.js';
import { errorMessage } from './responseError.js';

export class HttpClient {
	/**
	 * How long to wait for the bank's answer to one message, in milliseconds. Unset (the
	 * default) waits as long as the connection lasts; set it so that a bank that doesn't
	 * answer can't keep a dialog (and the caller) waiting forever.
	 */
	static timeoutMs: number | undefined = undefined;

	constructor(
		public url: string,
		public debug = false,
		public debugRaw = false,
	) {}

	async sendMessage(message: CustomerMessage): Promise<Message> {
		// Encoding fails on invalid data of the caller; that is not a communication failure
		const encodedMessage = message.encode();

		try {
			return await this.postMessage(message, encodedMessage);
		} catch (error) {
			if (error instanceof BankCommunicationError) {
				throw error;
			}
			throw new BankCommunicationError(errorMessage(error), { cause: error });
		}
	}

	private async postMessage(message: CustomerMessage, encodedMessage: string): Promise<Message> {
		const requestBuffer = Buffer.from(encodedMessage, 'latin1');

		if (this.debug) {
			console.log('Request Message:\n');

			if (this.debugRaw) {
				console.log(redactSignature(encodedMessage).split("'").join('\n'));
			} else {
				console.log(message.toString());
			}
		}

		const response = await fetch(this.url, {
			method: 'POST',
			headers: { 'Content-Type': 'text/plain' },
			body: requestBuffer.toString('base64'),
			signal:
				HttpClient.timeoutMs === undefined ? undefined : AbortSignal.timeout(HttpClient.timeoutMs),
			// A redirect is not followed: a 307 or 308 would send the message, and with it the
			// PIN, again to another address, and the bank may have processed it already. A bank
			// URL that redirects (for example http to https) therefore fails with status 3xx.
			redirect: 'manual',
		});

		if (response.ok) {
			const responseBuffer = Buffer.from(await response.text(), 'base64');
			const responseText = responseBuffer.toString('latin1');

			try {
				const customerOrderMessage = message as CustomerOrderMessage;
				const responseMessage = Message.decode(
					responseText,
					customerOrderMessage.supportsPartedResponseSegments
						? customerOrderMessage.orderResponseSegId
						: undefined,
				);
				// Every bank reply carries the bank's answers to the message (HIRMG) or to its
				// orders (HIRMS). A reply with neither, such as one cut off after its header,
				// leaves the outcome unknown.
				if (responseMessage.getBankAnswers().length === 0) {
					throw new Error('The bank reply carried no answer');
				}

				if (this.debug) {
					console.log('Response Message:\n');

					if (this.debugRaw) {
						console.log(responseText.split("'").join('\n'));
					} else {
						console.log(`Response Message:\n${responseMessage.toString(true)}\n`);
					}
				}
				return responseMessage;
			} catch (error) {
				// The response carries account data (balances, bookings, names), so it is only
				// printed when debugging was asked for
				if (this.debug) {
					console.error('Error decoding response message:', error);
					console.error('Response Message Content:\n', responseText.split("'").join('\n'));
				}
				throw error;
			}
		} else {
			// The body is left out of the error: errors end up in application logs, and
			// a bank's error page may echo parts of the request, which carries the PIN.
			const body = await response.text();
			if (this.debug) {
				console.log(`Error response:\n${body}`);
			}
			throw Error(`Request failed with status code ${response.status}`);
		}
	}
}

/**
 * Replace the signature end segment (HNSHA), which carries the PIN and TAN, in an encoded
 * message. A segment ends at the first `'` that is not escaped with `?`.
 */
export function redactSignature(encodedMessage: string): string {
	return encodedMessage.replace(/HNSHA:(?:\?.|[^'?])*'/g, "HNSHA:***'");
}
