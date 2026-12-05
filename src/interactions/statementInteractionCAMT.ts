import { internationalAccount } from '../accountDescriptor.js';
import type { AccountRef } from '../bankAccount.js';
import { CamtParser } from '../camtParser.js';
import type { FinTSConfig } from '../config.js';
import type { Message } from '../message.js';
import { rawDocument } from '../rawDocument.js';
import type { Segment } from '../segment.js';
import { HICAZ, type HICAZSegment } from '../segments/HICAZ.js';
import type { HICAZSParameter } from '../segments/HICAZS.js';
import { HKCAZ, type HKCAZSegment } from '../segments/HKCAZ.js';
import type { Statement } from '../statement.js';
import {
	type ClientResponse,
	CustomerOrderInteraction,
	type StatementResponse,
} from './customerInteraction.js';

export class StatementInteractionCAMT extends CustomerOrderInteraction {
	constructor(
		public account: AccountRef,
		public from?: Date,
		public to?: Date,
	) {
		super(HKCAZ.Id, HICAZ.Id);
	}

	createSegments(init: FinTSConfig): Segment[] {
		const bankAccount = init.getBankAccount(this.account);
		const version = init.getMaxSupportedTransactionVersion(HKCAZ.Id);
		if (!version) {
			throw Error(`There is no supported version for business transaction '${HKCAZ.Id}'`);
		}

		let acceptedCamtFormats = ['urn:iso:std:iso:20022:tech:xsd:camt.052.001.08'];

		const params = init.getTransactionParameters<HICAZSParameter>(HKCAZ.Id);

		if (params && params.supportedCamtFormats.length > 0) {
			acceptedCamtFormats = params.supportedCamtFormats.filter((format) =>
				format.startsWith('urn:iso:std:iso:20022:tech:xsd:camt.052.001.'),
			);
		}

		const hkcaz: HKCAZSegment = {
			header: { segId: HKCAZ.Id, segNr: 0, version: version },
			account: internationalAccount(init, bankAccount),
			acceptedCamtFormats: acceptedCamtFormats,
			allAccounts: false,
			from: this.from,
			to: this.to,
		};

		return [hkcaz];
	}

	prepareFailedResponse(response: ClientResponse): void {
		const statementResponse = response as StatementResponse;
		statementResponse.statements ??= [];
		statementResponse.rawDocuments ??= [];
	}

	handleResponse(response: Message, clientResponse: StatementResponse) {
		// A response the bank spread over several messages arrives as several HICAZ
		// segments, each carrying its own share of the CAMT documents. Taking only the
		// first one would silently drop everything after it.
		const camtMessages = response
			.findAllSegments<HICAZSegment>(HICAZ.Id)
			.flatMap((segment) => segment.bookedTransactions ?? []);

		clientResponse.statements = [];

		// Decode every document first, so callers get all of them as the bank sent them,
		// even when the built-in parser fails on one
		const xmlStrings = camtMessages.map((camtMessage) => {
			// The regex looks for the XML declaration `<?xml ... ?>`
			// and checks if it contains the attribute encoding="UTF-8".
			// The 'i' flag makes the match case-insensitive (e.g., for "utf-8").
			const isUtf8Encoded = /<\?xml[^>]*encoding="UTF-8"[^>]*\?>/i.test(camtMessage);
			// camtMessage is initially encoded as 'latin1' (ISO-8859-1), but actually contains UTF-8 data.
			// Therefore, we need to first convert it back to a buffer using 'latin1', and then decode it as 'utf8'.
			return isUtf8Encoded ? Buffer.from(camtMessage, 'latin1').toString('utf8') : camtMessage;
		});
		clientResponse.rawDocuments = xmlStrings.map((content, index) =>
			rawDocument('camt', content, camtMessages[index]),
		);

		if (xmlStrings.length > 0) {
			// A parse failure propagates: the response then fails (success=false) instead of
			// showing an empty result, which would look like an account without transactions.
			// Parse all CAMT messages (one per booking day) and combine statements
			const allStatements: Statement[] = [];
			for (const xmlString of xmlStrings) {
				const parser = new CamtParser(xmlString);
				const statements = parser.parse();
				allStatements.push(...statements);
			}
			clientResponse.statements = allStatements;
		} else {
			clientResponse.statements = [];
		}
	}
}
