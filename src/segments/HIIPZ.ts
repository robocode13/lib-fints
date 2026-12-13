import { AlphaNumeric } from '../dataElements/AlphaNumeric.js';
import type { Segment } from '../segment.js';
import { SegmentDefinition } from '../segmentDefinition.js';

export type HIIPZSegment = Segment & {
	/** The bank's reference of the order, for the status request HKIPS */
	orderReference?: string;
	/** How the order could be stopped: 1 reversal, 2 revocation, 3 delete, 4 recall */
	cancellationCode?: string;
	/** The status of the order, see instantTransferStatus() */
	status?: string;
};

/**
 * The bank's answer to an instant credit transfer (HKIPZ), FinTS 3.0 C.10.2.9.1
 *
 * The reference is mandatory, but read as optional: an answer to a payment that is out
 * must not become unreadable because of it.
 */
export class HIIPZ extends SegmentDefinition {
	static Id = 'HIIPZ';
	static Version = 1;
	constructor() {
		super(HIIPZ.Id);
	}
	version = HIIPZ.Version;
	elements = [
		new AlphaNumeric('orderReference', 0, 1, 99),
		new AlphaNumeric('cancellationCode', 0, 1, 1),
		new AlphaNumeric('status', 0, 1, 1),
	];
}
