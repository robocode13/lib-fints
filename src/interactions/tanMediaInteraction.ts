import { TanMediaClass, TanMediaType, TanStatus } from '../codes.js';
import type { FinTSConfig } from '../config.js';
import type { Message } from '../message.js';
import type { Segment } from '../segment.js';
import { HITAB, type HITABSegment } from '../segments/HITAB.js';
import { HKTAB, type HKTABSegment } from '../segments/HKTAB.js';
import { type ClientResponse, CustomerOrderInteraction } from './customerInteraction.js';

export interface TanMediaResponse extends ClientResponse {
	tanMediaList: string[];
}

export class TanMediaInteraction extends CustomerOrderInteraction {
	constructor() {
		super(HKTAB.Id, HITAB.Id);
	}

	createSegments(init: FinTSConfig): Segment[] {
		const version = init.getMaxSupportedTransactionVersion(HKTAB.Id);

		if (!version) {
			throw Error(`There is no supported version for business transaction '${HKTAB.Id}`);
		}

		const hktab: HKTABSegment = {
			header: { segId: HKTAB.Id, segNr: 0, version: version },
			// All media, because a Sparkasse refuses a request for only the active ones (as
			// HBCI4Java notes), so the active ones are picked from the answer
			mediaType: TanMediaType.All,
			mediaClass: TanMediaClass.All,
		};

		return [hktab];
	}

	handleResponse(response: Message, clientResponse: TanMediaResponse) {
		const hitab = response.findSegment<HITABSegment>(HITAB.Id);
		if (hitab) {
			clientResponse.tanMediaList = (hitab.mediaList ?? [])
				.filter(
					(media) =>
						media.status === TanStatus.Active || media.status === TanStatus.ActiveFollowUpCard,
				)
				.map((media) => media.name)
				.filter((name) => name) as string[];

			const tanMethod = this.dialog?.config.selectedTanMethod;
			if (tanMethod) {
				tanMethod.activeTanMedia = clientResponse.tanMediaList;
			}
		}
	}
}
