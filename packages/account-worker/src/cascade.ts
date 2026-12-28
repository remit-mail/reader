import type { RemitClient } from "@remit/backend/client";
import type {
	IAccountConfigRepository,
	IAccountExportRequestRepository,
	IAccountRepository,
	IAccountSettingRepository,
	IAddressRepository,
	IEnvelopeRepository,
	IMailboxLockRepository,
	IMailboxRepository,
	IMessageFlagRepository,
	IMessageRepository,
	ISyncWarningRepository,
	IThreadMessageRepository,
	MessageDescription,
} from "@remit/data-ports";

export interface CascadeEntity {
	entityType: string;
	key: Record<string, string>;
}

export interface CascadeServices {
	accountConfigService: IAccountConfigRepository;
	accountService: IAccountRepository;
	accountSettingService: IAccountSettingRepository;
	addressService: IAddressRepository;
	mailboxService: IMailboxRepository;
	messageService: IMessageRepository;
	messageFlagService: IMessageFlagRepository;
	envelopeService: IEnvelopeRepository;
	threadMessageService: IThreadMessageRepository;
	mailboxLockService: IMailboxLockRepository;
	accountExportRequestService: IAccountExportRequestRepository;
	syncWarningService: ISyncWarningRepository;
}

export type CascadeRepositories = Pick<
	RemitClient,
	| "accountConfig"
	| "account"
	| "accountSetting"
	| "address"
	| "mailbox"
	| "message"
	| "messageFlag"
	| "envelope"
	| "threadMessage"
	| "mailboxLock"
	| "accountExportRequest"
	| "syncWarning"
>;

export const cascadeServicesOf = (
	client: CascadeRepositories,
): CascadeServices => ({
	accountConfigService: client.accountConfig,
	accountService: client.account,
	accountSettingService: client.accountSetting,
	addressService: client.address,
	mailboxService: client.mailbox,
	messageService: client.message,
	messageFlagService: client.messageFlag,
	envelopeService: client.envelope,
	threadMessageService: client.threadMessage,
	mailboxLockService: client.mailboxLock,
	accountExportRequestService: client.accountExportRequest,
	syncWarningService: client.syncWarning,
});

export const collectMessageChildEntities = (
	entities: CascadeEntity[],
	messageData: MessageDescription,
): void => {
	for (const flag of messageData.messageFlag) {
		entities.push({
			entityType: "MessageFlag",
			key: { messageFlagId: flag.messageFlagId },
		});
	}
	for (const envelope of messageData.envelope) {
		entities.push({
			entityType: "Envelope",
			key: { envelopeId: envelope.envelopeId },
		});
	}
	for (const ref of messageData.messageReference) {
		entities.push({
			entityType: "MessageReference",
			key: { messageReferenceId: ref.messageReferenceId },
		});
	}
	for (const addr of messageData.envelopeAddress) {
		entities.push({
			entityType: "EnvelopeAddress",
			key: { envelopeAddressId: addr.envelopeAddressId },
		});
	}
	for (const bp of messageData.bodyPart) {
		entities.push({
			entityType: "BodyPart",
			key: { bodyPartId: bp.bodyPartId },
		});
	}
	for (const bpp of messageData.bodyPartParameter) {
		entities.push({
			entityType: "BodyPartParameter",
			key: { bodyPartParameterId: bpp.bodyPartParameterId },
		});
	}
	for (const rms of messageData.rawMessageStorage) {
		entities.push({
			entityType: "RawMessageStorage",
			key: { rawStorageId: rms.rawStorageId },
		});
	}
};
