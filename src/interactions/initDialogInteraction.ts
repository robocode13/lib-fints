import { type BankAccount, finTsAccountTypeToEnum } from '../bankAccount.js';
import type { BankAnswer } from '../bankAnswer.js';
import type { BankingInformation, BankMessage } from '../bankingInformation.js';
import type { BankTransaction } from '../bankTransaction.js';
import { Language, SyncMode, TanMediaRequirement } from '../codes.js';
import type { FinTSConfig } from '../config.js';
import type { Message } from '../message.js';
import type { Segment } from '../segment.js';
import type { BusinessTransactionParameterSegment } from '../segments/businessTransactionParameter.js';
import { HIBPA, type HIBPASegment } from '../segments/HIBPA.js';
import { HIKIM, type HIKIMSegment } from '../segments/HIKIM.js';
import { HIKOM, type HIKOMSegment, HTTPS_SERVICE } from '../segments/HIKOM.js';
import { HIPINS, type HIPINSSegment } from '../segments/HIPINS.js';
import { HISYN, type HISYNSegment } from '../segments/HISYN.js';
import { HITANS, type HITANSSegment, type HitansTanMethod } from '../segments/HITANS.js';
import { HIUPA, type HIUPASegment } from '../segments/HIUPA.js';
import { HIUPD, type HIUPDSegment } from '../segments/HIUPD.js';
import { HIVPPS, type HIVPPSParameter } from '../segments/HIVPPS.js';
import { HKIDN, type HKIDNSegment } from '../segments/HKIDN.js';
import { HKSPA } from '../segments/HKSPA.js';
import { HKSYN, type HKSYNSegment } from '../segments/HKSYN.js';
import { HKTAB } from '../segments/HKTAB.js';
import { HKVPP } from '../segments/HKVPP.js';
import { HKVVB, type HKVVBSegment } from '../segments/HKVVB.js';
import { getSegmentDefinition } from '../segments/registry.js';
import type { TanMethod } from '../tanMethod.js';
import { type ClientResponse, CustomerInteraction } from './customerInteraction.js';
import { SepaAccountInteraction } from './sepaAccountInteraction.js';
import { TanMediaInteraction } from './tanMediaInteraction.js';

export interface InitResponse extends ClientResponse {
	bankingInformation?: BankingInformation;
}

export class InitDialogInteraction extends CustomerInteraction {
	constructor(
		public config: FinTSConfig,
		public syncSystemId = false,
	) {
		super(HKIDN.Id);
	}

	createSegments(init: FinTSConfig): Segment[] {
		const segments = [];

		const hkidn: HKIDNSegment = {
			header: { segId: HKIDN.Id, segNr: 0, version: HKIDN.Version },
			bank: { country: init.countryCode, bankId: init.bankId },
			customerId: init.customerId ?? init.userId ?? '9999999999',
			systemId: init.bankingInformation.systemId,
			systemIdRequired: this.config.userId ? 1 : 0,
		};

		segments.push(hkidn);

		const hkvvb: HKVVBSegment = {
			header: { segId: HKVVB.Id, segNr: 0, version: HKVVB.Version },
			bpdVersion: this.needsFullBpd(init) ? 0 : (init.bankingInformation.bpd?.version ?? 0),
			updVersion: init.bankingInformation.upd?.version ?? 0,
			dialogLanguage: Language.Default,
			productId: init.productId,
			productVersion: init.productVersion,
		};

		segments.push(hkvvb);

		if (this.syncSystemId && this.config.userId && init.bankingInformation.systemId === '0') {
			const hksyn: HKSYNSegment = {
				header: { segId: HKSYN.Id, segNr: 0, version: HKSYN.Version },
				mode: SyncMode.NewSystemId,
			};

			segments.push(hksyn);
		}

		return segments;
	}

	/**
	 * Whether a synchronization asks for the whole BPD again although a version is cached:
	 * an earlier release saved the version of HIVPPS without its content, and the bank
	 * sends the BPD only when the version asked for is older than its own. Only for a
	 * version of HIVPPS this library reads: the parameters of any other stay unread.
	 */
	private needsFullBpd(init: FinTSConfig): boolean {
		if (!this.syncSystemId || !init.isTransactionSupported(HKVPP.Id)) {
			return false;
		}

		const readable = getSegmentDefinition(HIVPPS.Id)?.version ?? 0;
		const versions =
			init.bankingInformation.bpd?.allowedTransactions.find((t) => t.transId === HKVPP.Id)
				?.versions ?? [];

		if (!versions.some((version) => version <= readable)) {
			return false;
		}

		const params = init.getTransactionParameters<HIVPPSParameter>(HKVPP.Id);
		return !Array.isArray(params?.vopRequiredTransactions);
	}

	handleResponse(response: Message, clientResponse: InitResponse) {
		const hisyn = response.findSegment<HISYNSegment>(HISYN.Id);
		if (hisyn?.systemId) {
			this.config.bankingInformation.systemId = hisyn.systemId;
		}

		const bankAnswers: BankAnswer[] = clientResponse.bankAnswers;

		const hibpa = response.findSegment<HIBPASegment>(HIBPA.Id);

		if (hibpa) {
			const hitansSegments = response.findAllSegments<HITANSSegment>(HITANS.Id);
			hitansSegments.sort((a, b) => b.header.version - a.header.version);
			const supportedTanMethods: TanMethod[] = [];
			hitansSegments.forEach((hitans) => {
				supportedTanMethods.push(
					...(hitans?.params.tanMethods
						.map((method) => ({
							id: method.secFunc,
							name: method.methodName,
							version: hitans.header.version,
							isDecoupled: isDecoupledTanMethod(method),
							activeTanMediaCount: method.activeTanMedia,
							activeTanMedia: [],
							tanMediaRequirement: method.tanMediaRequired,
							decoupled: isDecoupledTanMethod(method)
								? {
										maxStatusRequests: method.decoupledMaxStatusRequests ?? 0,
										waitingSecondsBeforeFirstStatusRequest:
											method.decoupledWaitBeforeFirstStatusRequest ?? 0,
										waitingSecondsBetweenStatusRequests:
											method.decoupledWaitBetweenStatusRequests ?? 0,
										manualConfirmationAllowed: method.decoupledManualConfirmationAllowed ?? false,
										autoConfirmationAllowed: method.decoupledAutoConfirmationAllowed ?? false,
									}
								: undefined,
						}))
						.filter(
							(method) => !supportedTanMethods.some((existing) => existing.id === method.id),
						) ?? []),
				);
			});

			// The PIN goes to this address in every later dialog, so the bank's HIKOM entries are only
			// followed when the caller asked for it, and then only an HTTPS entry (service 3).
			let bankingUrl = this.config.bankingUrl;
			if (this.config.followBankEndpoint) {
				const hikom = response.findSegment<HIKOMSegment>(HIKOM.Id);
				const https = hikom?.comParams.find((entry) => entry.service === HTTPS_SERVICE);
				if (https) {
					bankingUrl = https.address.toLowerCase().startsWith('https://')
						? https.address
						: `https://${https.address}`;
				}
			}

			const hipins = response.findSegment<HIPINSSegment>(HIPINS.Id);

			if (!hipins) {
				throw new Error(
					'Bank does not support PIN/TAN transactions (HIPINS segment not found in BPA)',
				);
			}

			const bankTransactions: BankTransaction[] = hipins.params.transactions.map((t) => {
				return { transId: t.transId, tanRequired: t.tanRequired, versions: [] };
			});

			bankTransactions.forEach((transaction) => {
				if (transaction.transId.startsWith('HK') || transaction.transId.startsWith('DK')) {
					const paramSegId = `HI${transaction.transId.slice(2)}S`;
					const paramSegments = [
						...response.findAllSegments<BusinessTransactionParameterSegment<unknown>>(paramSegId),
					];

					const unknownParamSegments = [...response.findAllUnknownSegments(paramSegId)];

					paramSegments.forEach((paramSegment) => {
						if (paramSegment) {
							transaction.versions.push(paramSegment.header.version);
							transaction.params = paramSegment.params;
						}
					});

					unknownParamSegments.forEach((paramSegment) => {
						if (paramSegment) {
							transaction.versions.push(paramSegment.header.version);
						}
					});
				}
			});

			const bpd = {
				version: hibpa?.bpdVersion,
				countryCode: hibpa?.bank.country,
				bankId: hibpa?.bank.bankId,
				bankName: hibpa?.bankName,
				maxTransactionsPerMessage: hibpa?.maxNumTransactions,
				supportedLanguages: hibpa?.supportedLanguages,
				supportedHbciVersions: hibpa?.supportedHbciVersions,
				url: bankingUrl,
				supportedTanMethods: supportedTanMethods,
				availableTanMethodIds: [],
				allowedTransactions: bankTransactions,
			};

			this.config.bankingInformation.bpd = bpd;
		}

		const tanMethodMessaqe = bankAnswers.find((answer) => answer.code === 3920);

		if (tanMethodMessaqe && this.config.bankingInformation.bpd) {
			this.config.bankingInformation.bpd.availableTanMethodIds =
				tanMethodMessaqe.params?.map((p) => Number.parseInt(p, 10)) ?? [];
		}

		const hiupa = response.findSegment<HIUPASegment>(HIUPA.Id);

		if (hiupa) {
			const hiupds = response.findAllSegments<HIUPDSegment>(HIUPD.Id);
			const accounts: BankAccount[] = hiupds
				.filter((upd) => upd.account)
				.map((upd) => {
					return {
						accountNumber: upd.account.accountNumber,
						subAccountId: upd.account.subAccountId,
						bank: upd.account.bank,
						iban: upd.iban,
						customerId: upd.customerId,
						accountType: finTsAccountTypeToEnum(upd.accountType),
						currency: upd.currency,
						holder1: upd.accountHolder1,
						holder2: upd.accountHolder2,
						product: upd.accountProduct,
						limit: upd.accountLimit,
						allowedTransactions: upd.allowedTransactions?.filter((t) => !!t),
					};
				});

			const upd = {
				version: hiupa.updVersion,
				usage: hiupa.updUsage,
				bankAccounts: accounts,
			};

			this.config.bankingInformation.upd = upd;
		}

		const hikimSegments = response.findAllSegments<HIKIMSegment>(HIKIM.Id);
		const bankMessages: BankMessage[] = hikimSegments.map((s) => ({
			subject: s.subject,
			text: s.text,
		}));
		this.config.bankingInformation.bankMessages = bankMessages;

		clientResponse.bankingInformation = this.config.bankingInformation;

		// A dialog opened for a PIN/TAN management order carries only that order (FinTS
		// PIN/TAN chapter B.4.3.1)
		if (this.dialog?.initTanReference !== undefined) {
			return;
		}

		if (
			this.config.selectedTanMethod &&
			this.config.selectedTanMethod.tanMediaRequirement > TanMediaRequirement.NotAllowed &&
			this.config.isTransactionSupported(HKTAB.Id)
		) {
			this.dialog?.addCustomerInteraction(new TanMediaInteraction(), true);
		}

		const bankAccounts = this.config.bankingInformation?.upd?.bankAccounts;

		if (bankAccounts) {
			if (
				bankAccounts.some((account) => account.isSepaAccount === undefined) &&
				this.config.isTransactionSupported(HKSPA.Id)
			) {
				this.dialog?.addCustomerInteraction(new SepaAccountInteraction(), true);
			}
		}
	}
}

function isDecoupledTanMethod(tanMethod: HitansTanMethod): boolean {
	if (tanMethod.zkaMethod === 'Decoupled' || tanMethod.zkaMethod === 'DecoupledPush') {
		return true;
	}

	if (
		tanMethod.decoupledMaxStatusRequests !== undefined ||
		tanMethod.decoupledWaitBeforeFirstStatusRequest !== undefined ||
		tanMethod.decoupledWaitBetweenStatusRequests !== undefined ||
		tanMethod.decoupledManualConfirmationAllowed !== undefined ||
		tanMethod.decoupledAutoConfirmationAllowed !== undefined
	) {
		return true;
	}

	return false;
}
