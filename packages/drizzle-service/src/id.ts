import {
	base36uuid,
	base36uuidv5,
	REMIT_NAMESPACE,
} from "@remit/data-ports/id";
import { v5 as uuidv5 } from "uuid";

// A 25-char base36-encoded UUID, matching the id format the API contract
// enforces (path params carry minLength 25) and the electrodb adapter's
// base36uuid. The prior Math.random-based generator produced variable-length
// ids (~19 chars) that failed `{accountId}`/`{messageId}` path validation.
export const randomId = (): string => base36uuid();

export const generateDeterministicId = (name: string): string =>
	uuidv5(name, REMIT_NAMESPACE);

// Deterministic base36-encoded UUIDv5, byte-identical to the electrodb
// adapter's `base36uuidv5` so a `MessageLabel` derived from the same
// (messageId, labelId) keys the same row on either backend.
export const deterministicBase36Id = (name: string): string =>
	base36uuidv5(name, REMIT_NAMESPACE);

export const bodyPartId = (messageId: string, partPath: string): string =>
	generateDeterministicId(`${messageId}:${partPath}`);

export const rootBodyPartId = (messageId: string): string =>
	bodyPartId(messageId, "0");

export const bodyPartParameterId = (
	messageId: string,
	partPath: string,
	parameterName: string,
): string =>
	generateDeterministicId(`${messageId}:${partPath}:${parameterName}`);

export const envelopeId = (messageId: string): string =>
	generateDeterministicId(`envelope:${messageId}`);

export const envelopeAddressId = (
	messageId: string,
	role: string,
	order: number,
): string =>
	generateDeterministicId(`envelopeaddress:${messageId}:${role}:${order}`);

export const messageReferenceId = (
	messageId: string,
	referenceType: string,
	referenceOrder: number,
): string =>
	deterministicBase36Id(
		`msgref:${messageId}:${referenceType}:${referenceOrder}`,
	);

export const messageFlagId = (messageId: string, flagName: string): string =>
	deterministicBase36Id(`msgflag:${messageId}:${flagName}`);
