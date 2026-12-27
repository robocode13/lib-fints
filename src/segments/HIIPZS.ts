import { AlphaNumeric } from '../dataElements/AlphaNumeric.js';
import { Numeric } from '../dataElements/Numeric.js';
import { DataGroup } from '../dataGroups/DataGroup.js';
import type { Segment } from '../segment.js';
import { SegmentDefinition } from '../segmentDefinition.js';

export type HIIPZSParameter = {
	purposeCodes?: string;
	/** Up to 9 entries; when the bank lists none, those of HISPAS apply */
	supportedSepaFormats?: string[];
};

export type HIIPZSSegment = Segment & {
	maxTrans: number;
	minSigs: number;
	secClass: number;
	params?: HIIPZSParameter;
};

/**
 * Parameters for the HKIPZ business transaction (SEPA instant credit transfer, single)
 *
 * The parameter group is mandatory, but everything in it is optional, so a bank that
 * leaves it out altogether is read as one that lists nothing.
 */
export class HIIPZS extends SegmentDefinition {
	static Id = 'HIIPZS';
	static Version = 1;
	constructor() {
		super(HIIPZS.Id);
	}
	version = HIIPZS.Version;
	elements = [
		new Numeric('maxTrans', 1, 1, 3),
		new Numeric('minSigs', 1, 1, 1),
		new Numeric('secClass', 1, 1, 1),
		new DataGroup(
			'params',
			[
				new AlphaNumeric('purposeCodes', 0, 1, 4096),
				new AlphaNumeric('supportedSepaFormats', 0, 9, 256),
			],
			0,
			1,
		),
	];
}
