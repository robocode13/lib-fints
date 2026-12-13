import { AlphaNumeric } from '../dataElements/AlphaNumeric.js';
import { Binary } from '../dataElements/Binary.js';
import {
	type InternationalAccount,
	InternationalAccountGroup,
} from '../dataGroups/InternationalAccount.js';
import type { Segment } from '../segment.js';
import { SegmentDefinition } from '../segmentDefinition.js';

export type HIIPSSegment = Segment & {
	account: InternationalAccount;
	sepaDescriptor?: string;
	sepaPainMessage?: string;
	orderReference: string;
	/** How the order could be stopped: 1 reversal, 2 revocation, 3 delete, 4 recall */
	cancellationCode?: string;
	/** The status of the order, see instantTransferStatus() */
	status?: string;
};

/**
 * The status of an instant credit transfer, the answer to HKIPS, FinTS 3.0 C.10.2.9.2
 */
export class HIIPS extends SegmentDefinition {
	static Id = 'HIIPS';
	static Version = 1;
	constructor() {
		super(HIIPS.Id);
	}
	version = HIIPS.Version;
	elements = [
		new InternationalAccountGroup('account', 1, 1),
		new AlphaNumeric('sepaDescriptor', 0, 1, 256),
		new Binary('sepaPainMessage', 0, 1),
		new AlphaNumeric('orderReference', 1, 1, 99),
		new AlphaNumeric('cancellationCode', 0, 1, 1),
		new AlphaNumeric('status', 0, 1, 1),
	];
}
