import type { BankAnswer } from '../bankAnswer.js';
import type { FinTSConfig } from '../config.js';
import type { Dialog } from '../dialog.js';
import type { CustomerMessage, Message } from '../message.js';
import type { RawDocument } from '../rawDocument.js';
import { type ResponseError, toResponseError } from '../responseError.js';
import type { Segment } from '../segment.js';
import { HITAN, type HITANSegment } from '../segments/HITAN.js';
import { HNHBK, type HNHBKSegment } from '../segments/HNHBK.js';
import type { Statement } from '../statement.js';

export interface PhotoTan {
	mimeType: string;
	image: Uint8Array;
}

/**
 * The response from the client after a customer interaction
 * @property dialogId The dialog ID of the current dialog
 * @property success Whether the interaction was successful
 * @property bankingInformationUpdated Whether the banking information were updated
 * @property bankAnswers The answers from the bank
 * @property requiresTan Whether security approval is required to continue the transaction (a user entered TAN or decoupled approval)
 * @property tanReference A reference for the TAN which needs to be provided in the continuation method
 * @property tanChallenge A prompt provided by the bank which should be displayed to the user to enter the TAN
 * @property tanMediaName The name of the TAN media to use for the TAN input
 */
export interface ClientResponse {
	dialogId: string;
	success: boolean;
	bankingInformationUpdated: boolean;
	bankAnswers: BankAnswer[];
	requiresTan: boolean;
	tanReference?: string;
	tanChallenge?: string;
	tanPhoto?: PhotoTan;
	/**
	 * The raw HHD UC challenge from HITAN, untouched. photoTAN banks put an
	 * image container here (see tanPhoto), chipTAN banks the flicker code data
	 * (HHD 1.3/1.4 start code and data elements) that a client renders as the
	 * optical flicker animation. Only this raw form is usable for chipTAN.
	 */
	tanChallengeHhdUc?: string;
	tanMediaName?: string;
	/**
	 * Set when the bank's answer was received but could not be processed, e.g. a statement
	 * that does not parse. `success` is false then. Bank-side problems are reported in
	 * `bankAnswers` instead. `cause` holds the original error.
	 */
	error?: ResponseError;
}

export interface StatementResponse extends ClientResponse {
	statements: Statement[];
	/**
	 * The statement documents exactly as the bank sent them: one CAMT XML document per
	 * booking day (already decoded to a string), or the MT940 stream as one document.
	 * Lets callers run their own parser, e.g. to read fields the built-in parsers skip
	 * or to treat downloaded and uploaded statements alike. `bytes` are the exact bytes of the
	 * bank before any decoding, for archiving and hashing.
	 */
	rawDocuments?: RawDocument[];
}

export abstract class CustomerInteraction {
	dialog?: Dialog;

	constructor(public segId: string) {}

	getSegments(config: FinTSConfig): Segment[] {
		return this.createSegments(config);
	}

	handleClientResponse(message: Message): ClientResponse {
		const clientResponse = this.handleBaseResponse(message);

		const currentBankingInformationSnapshot = JSON.stringify(
			this.dialog?.config.bankingInformation,
		);

		if (clientResponse.success && !clientResponse.requiresTan) {
			try {
				this.handleResponse(message, clientResponse);
			} catch (error) {
				// The bank answered, but its answer could not be processed. This is reported as a
				// failed response, not thrown, so callers have one place to look and whatever the
				// interaction already put into the response (e.g. raw documents) stays available.
				clientResponse.success = false;
				clientResponse.error = toResponseError(error);
				this.prepareFailedResponse(clientResponse);
			}
		}

		clientResponse.bankingInformationUpdated =
			currentBankingInformationSnapshot !== JSON.stringify(this.dialog?.config.bankingInformation);

		return clientResponse;
	}

	/**
	 * Whether the dialog has to stop after this response for a decision of the caller,
	 * although the response was successful and needs no TAN. The dialog stays open; the
	 * caller continues it with `Dialog.continueWith()` or ends it with `Dialog.end()`.
	 * @param _clientResponse the response just handled by this interaction
	 */
	awaitsCaller(_clientResponse: ClientResponse): boolean {
		return false;
	}

	/**
	 * Whether the message with this interaction's segments carries an HKTAN (process 4),
	 * given what the bank's parameters say for its transaction. Called after `getSegments()`.
	 * @param tanRequired whether the BPD require a TAN for the interaction's transaction
	 */
	needsTanSegment(tanRequired: boolean): boolean {
		return tanRequired;
	}

	/**
	 * Segments to send along with the TAN when this interaction is continued with
	 * `Dialog.continue()`, placed before the HKTAN segment
	 * @param _config the configuration of the dialog
	 */
	getTanMessageSegments(_config: FinTSConfig): Segment[] {
		return [];
	}

	/**
	 * Sees every message with this interaction's segments right before it is sent, the
	 * repetition of a message for a parted answer included
	 * @param _message the message, complete; its segments are numbered by position
	 * @throws Error to refuse it: the message is not sent and takes no message number
	 */
	beforeSend(_message: CustomerMessage): void {}

	/**
	 * Called with a response that failed before the bank's answer could be turned into a result,
	 * so the fields that callers read from this kind of response are present and empty. Does
	 * nothing by default.
	 */
	prepareFailedResponse(_response: ClientResponse): void {}

	protected abstract createSegments(config: FinTSConfig): Segment[];
	protected abstract handleResponse(response: Message, clientResponse: ClientResponse): void;

	private parseHHDUC(tanChallengeHHDUC: string): PhotoTan {
		let offset = 0;
		// convert the string with binary data to a byte array
		const bytes = new Uint8Array(tanChallengeHHDUC.length);
		for (let i = 0; i < tanChallengeHHDUC.length; i++) {
			bytes[i] = tanChallengeHHDUC.charCodeAt(i) & 0xff;
		}
		const countAsString = Array.from(bytes.slice(offset, 2), (b) => String(b)).join('');
		offset += 2;
		const count = parseInt(countAsString, 10);
		const mimeTypeArray = bytes.slice(offset, offset + count);
		const mimeType = new TextDecoder('iso-8859-1').decode(mimeTypeArray);
		offset += count;
		// image size is 2 bytes, little endian
		const hi = bytes[offset];
		const lo = bytes[offset + 1];
		const imageSize = (hi << 8) + lo;
		offset += 2;
		const image = bytes.slice(offset, offset + imageSize);
		return { mimeType, image };
	}

	private handleBaseResponse(response: Message): ClientResponse {
		const hnhbk = response.findSegment<HNHBKSegment>(HNHBK.Id);
		const dialogId = hnhbk?.dialogId ?? '';
		const bankAnswers = response.getBankAnswers();

		if (
			response.hasReturnCode(30) ||
			response.hasReturnCode(3955) ||
			response.hasReturnCode(3956) ||
			response.hasReturnCode(3957)
		) {
			const hitan = response.findSegment<HITANSegment>(HITAN.Id);
			if (hitan) {
				return {
					dialogId,
					success: true,
					bankingInformationUpdated: false,
					bankAnswers: bankAnswers,
					requiresTan: true,
					tanReference: hitan.orderReference,
					tanChallenge:
						hitan.challenge ??
						bankAnswers.find((answer) => answer.code === 3955)?.text ??
						bankAnswers.find((answer) => answer.code === 3956)?.text ??
						bankAnswers.find((answer) => answer.code === 3957)?.text ??
						'',
					tanPhoto: hitan.challengeHhdUc ? this.parseHHDUC(hitan.challengeHhdUc) : undefined,
					tanChallengeHhdUc: hitan.challengeHhdUc,
					tanMediaName: hitan.tanMedia,
				};
			} else {
				throw new Error(
					'HITAN segment not found in response, despite return code indicating security approval',
				);
			}
		}

		return {
			dialogId,
			success: response.getHighestReturnCode() < 9000,
			bankingInformationUpdated: false,
			bankAnswers: bankAnswers,
			requiresTan: false,
		};
	}
}

export abstract class CustomerOrderInteraction extends CustomerInteraction {
	constructor(
		segId: string,
		public responseSegId: string,
	) {
		super(segId);
	}
}
