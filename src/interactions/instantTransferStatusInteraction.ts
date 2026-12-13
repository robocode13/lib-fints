import { internationalAccount } from '../accountDescriptor.js';
import { type AccountRef, describeAccount } from '../bankAccount.js';
import type { FinTSConfig } from '../config.js';
import type { Message } from '../message.js';
import { PAIN_001_001_09 } from '../pain001Builder.js';
import type { Segment } from '../segment.js';
import { HIIPS, type HIIPSSegment } from '../segments/HIIPS.js';
import type { HIIPSSParameter } from '../segments/HIIPSS.js';
import type { HISPASParameter } from '../segments/HISPAS.js';
import { HKIPS, type HKIPSSegment } from '../segments/HKIPS.js';
import { HKSPA } from '../segments/HKSPA.js';
import { type ClientResponse, CustomerOrderInteraction } from './customerInteraction.js';

/**
 * What became of an instant transfer, as the bank says:
 * - executed: the money is available to the payee
 * - rejected: the payer's or the payee's bank rejected it, or it failed
 * - pending: the bank is still processing it; ask again
 * - unknown: the bank gave no status, or one that says neither; check the account
 */
export type InstantTransferStatus = 'executed' | 'rejected' | 'pending' | 'unknown';

/**
 * @property status what became of the transfer; only present when the bank answered, that
 * is with `success` and without `requiresTan`
 */
export interface InstantTransferStatusResponse extends ClientResponse {
	status?: InstantTransferStatus;
}

/** The bank wants to be asked again later */
const ASK_AGAIN = 3045;

/**
 * Reads "Status SEPA-Auftrag" version 2 (FinTS 3.0 data dictionary). 4 (processed, booking
 * initiated) is not the payee's money yet, and 5 is a return or recall, which says neither.
 */
export function instantTransferStatus(status: string | undefined): InstantTransferStatus {
	switch (status) {
		case '7':
			return 'executed';
		case '2':
		case '6':
		case '8':
		case '9':
			return 'rejected';
		case '1':
		case '3':
		case '4':
			return 'pending';
		default:
			return 'unknown';
	}
}

/** Asks for the status of an instant transfer (HKIPS); it only reads */
export class InstantTransferStatusInteraction extends CustomerOrderInteraction {
	constructor(
		public account: AccountRef,
		public orderReference: string,
	) {
		super(HKIPS.Id, HIIPS.Id);
	}

	protected createSegments(config: FinTSConfig): Segment[] {
		const version = config.getMaxSupportedTransactionVersion(HKIPS.Id);

		if (!version) {
			throw new Error(`There is no supported version for business transaction '${HKIPS.Id}'`);
		}

		const bankAccount = config.getBankAccount(this.account);

		if (!bankAccount.iban) {
			throw new Error(`account ${describeAccount(this.account)} has no IBAN`);
		}

		// As the bank writes them, first those of HIIPSS, else those of HISPAS
		const formats = [
			config.getTransactionParameters<HIIPSSParameter>(HKIPS.Id)?.supportedSepaFormats,
			config.getTransactionParameters<HISPASParameter>(HKSPA.Id)?.supportedSepaFormats,
		].map((list) => list?.filter((format) => !!format) ?? []);

		const hkips: HKIPSSegment = {
			header: { segId: HKIPS.Id, segNr: 0, version },
			account: internationalAccount(config, bankAccount),
			supportedSepaFormats: formats.find((list) => list.length) ?? [PAIN_001_001_09],
			orderReference: this.orderReference,
		};

		return [hkips];
	}

	protected handleResponse(response: Message, clientResponse: InstantTransferStatusResponse) {
		const hiips = response.findSegment<HIIPSSegment>(HIIPS.Id);

		if (hiips && hiips.orderReference !== this.orderReference) {
			throw new Error('The bank sent the status of another order than the one asked for');
		}

		clientResponse.status = response.hasReturnCode(ASK_AGAIN)
			? 'pending'
			: instantTransferStatus(hiips?.status);
	}
}
