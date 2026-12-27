import { AlphaNumeric } from '../dataElements/AlphaNumeric.js';
import { DataGroup } from '../dataGroups/DataGroup.js';
import {
	type InternationalAccount,
	InternationalAccountGroup,
} from '../dataGroups/InternationalAccount.js';
import type { Segment } from '../segment.js';
import { SegmentDefinition } from '../segmentDefinition.js';

export type HKIPSSegment = Segment & {
	account: InternationalAccount;
	/** The SEPA formats the bank may answer in, out of those it lists itself */
	supportedSepaFormats: string[];
	orderReference: string;
};

/**
 * Asks for the status of an instant credit transfer, FinTS 3.0 C.10.2.9.2
 */
export class HKIPS extends SegmentDefinition {
	static Id = 'HKIPS';
	static Version = 1;
	constructor() {
		super(HKIPS.Id);
	}
	version = HKIPS.Version;
	elements = [
		new InternationalAccountGroup('account', 1, 1),
		new DataGroup('supportedSepaFormats', [new AlphaNumeric('sepaFormat', 1, 99, 256)], 1, 1),
		new AlphaNumeric('orderReference', 1, 1, 99),
	];
}
