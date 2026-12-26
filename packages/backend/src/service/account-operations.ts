import type {
	AccountResponse,
	AppointFolderRoleInput,
	CanonicalMailboxRole,
	CreateAccountInput,
	DeleteAccountResponse,
	TestConnectionInput,
	TestConnectionResponse,
	UpdateAccountInput,
} from "@remit/api-openapi-types";
import type {
	AccountItem,
	UpdateAccountInput as AccountUpdate,
	IAccountRepository,
	UpsertAccountSettingInput,
} from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import {
	linkedProviderOf,
	signInProviderOf,
} from "@remit/data-ports/account-sign-in";
import { readResolvedClassification } from "@remit/data-ports/classification-resolver";
import { BadRequestError, ConflictError } from "@remit/data-ports/errors";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
	OutsideClassification,
} from "@remit/domain-enums";
import { logger } from "@remit/logger";
import {
	type AccountProvider,
	bringsNoMail,
	createAccessTokenService,
	isMailServerOf,
	type ListedProvider,
	orderServices,
	type ProviderList,
	providerByKey,
	RefreshTokenError,
} from "@remit/mail-oauth-service";
import {
	folderInAccount,
	hasStoredCredential,
	ownedAccount,
	resolveConnectionCredentials,
	settledFolder,
	testImapConnection,
} from "@remit/mailbox-service";
import {
	outsideClassificationName,
	outsideClassificationOf,
} from "@remit/mailbox-service/classifier";
import {
	deserializeEncryptedPayload,
	type SecretsService,
	serializeEncryptedPayload,
} from "@remit/secrets-service";
import { verifySmtpConnection } from "@remit/smtp-service";
import {
	assertNoDuplicateMailbox,
	assertNotOAuthCreate,
	assertPasswordProvided,
	resolveServerUpdate,
	resolveSyncedServices,
	type ServerUpdate,
	toAccountResponse,
} from "../handlers/account-guards.js";
import {
	loadAccountOverrides,
	upsertAccountDisplayName,
	writeAccountComposeLanguages,
	writeAccountMuted,
} from "../handlers/account-overrides.js";
import {
	loadSignatureForAccount,
	upsertAccountSignature,
} from "../handlers/account-signature.js";
import {
	resolveAccountFolderAppointments,
	writeFolderRoleAppointment,
} from "../handlers/folder-role-appointments.js";
import { deleteAccount } from "./account-deletion.js";
import {
	calendarSignInOf,
	requestAccountCalendars,
} from "./calendar-refresh.js";
import type { MailTransports } from "./create-remit-client.js";
import type { RemitClient } from "./data-client.js";
import { fireAndForget } from "./fire-and-forget.js";
import { testMailLogins } from "./mail-logins.js";
import { unwrap } from "./refusal.js";
import { hasAddress, serviceAddressOf, toAccountSignIn } from "./sign-in.js";
import { triggerAccountSync } from "./trigger-sync.js";

export { assertNotOAuthCreate, assertPasswordProvided, toAccountResponse };

const linkedProvider = async (
	providers: ProviderList,
	account: AccountItem,
): Promise<AccountProvider | undefined> => {
	const key = linkedProviderOf(account);
	if (!key) return undefined;
	return (await providerByKey(providers, key)).provider;
};

/** The answer about one account, with everything that is stored beside its row. */
const accountResponseFor = async (
	client: RemitClient<never>,
	account: AccountItem,
): Promise<AccountResponse> => {
	const { accountSetting, mailbox, calendarStore, providers } = client;
	const { accountConfigId, accountId } = account;
	const [
		signature,
		overrides,
		folderAppointments,
		openChanges,
		settings,
		service,
		listed,
	] = await Promise.all([
		loadSignatureForAccount(accountSetting, accountConfigId, accountId),
		loadAccountOverrides(accountSetting, accountConfigId, accountId),
		resolveAccountFolderAppointments(
			{ mailbox, accountSetting },
			accountConfigId,
			accountId,
		),
		calendarStore.repos.calendarChange.countByAccount(accountConfigId),
		accountSetting.getMany(
			[accountConfigId],
			[outsideClassificationName(accountId)],
		),
		readResolvedClassification(client, accountConfigId),
		providers(),
	]);
	return toAccountResponse(
		account,
		signature,
		overrides,
		folderAppointments,
		toAccountSignIn(account, listed, openChanges.get(accountId) ?? 0, {
			settings,
			baseUrl: serviceAddressOf(service),
		}),
	);
};

export const appointFolderRoleFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	accountId: string,
	role: CanonicalMailboxRole,
	input: AppointFolderRoleInput,
) => {
	const { account, accountSetting, mailbox } = client;
	const existing = await account.get(accountId);
	unwrap(ownedAccount(existing, accountConfigId, "act"));
	let lastKnownPath: string | undefined;
	if (input.mailboxId) {
		const target = await mailbox.get(accountId, input.mailboxId);
		unwrap(folderInAccount(target, accountId, "act"));
		unwrap(settledFolder(target));
		lastKnownPath = target.fullPath;
	}
	await writeFolderRoleAppointment(
		accountSetting,
		accountConfigId,
		accountId,
		role,
		input.mailboxId ?? null,
		lastKnownPath,
	);
	return accountResponseFor(client, existing);
};

export const triggerAccountSyncSafe = async (
	client: RemitClient<"sync">,
	accountId: string,
): Promise<void> => {
	// Best-effort: account creation must still return 200 even if the sync
	// enqueue fails. fireAndForget catches and logs every rejection loudly with
	// the alertable structured fields and never rejects, so a failure here (SQS
	// unreachable in smoke/e2e, an IAM/SQS misconfig in prod) cannot leak an
	// unhandled rejection onto an unrelated in-flight request.
	await fireAndForget(
		async () => {
			const { eventId } = await triggerAccountSync({
				queue: client.queues.sync,
				accountId,
			});
			// biome-ignore lint/plugin/no-logger-info: sync-triggered-for-new-account is an audit-grade signal
			logger.info({ accountId, eventId }, "Sync triggered for new account");
		},
		{
			source: "account_create",
			message: "Failed to enqueue SYNC_MAILBOXES for new account (best-effort)",
			ids: { accountId },
		},
	);
};

/**
 * A mail that waited for the app password goes out through the sign-in that took
 * its place. Best-effort: the person can also send it again from the outbox.
 */
export const sendWaitingForPasswordSafe = (
	client: RemitClient<"smtp">,
	accountId: string,
): Promise<void> =>
	fireAndForget(() => client.outboxQueue.sendWaitingForPassword(accountId), {
		alert: "send_trigger_failed",
		source: "sign_in",
		message:
			"Failed to order the mails that waited for a password (best-effort)",
		ids: { accountId },
	});

/**
 * The first read of the calendars that a sign-in brings. Best-effort, as for the
 * mail: when it gets lost, the first look at the calendar asks for it again.
 */
export const triggerCalendarSyncSafe = async (
	client: RemitClient<"calendar">,
	account: AccountItem,
): Promise<void> => {
	if (!(await calendarSignInOf(account, client.providers))) return;
	const { accountId, accountConfigId } = account;
	await fireAndForget(
		async () =>
			requestAccountCalendars(
				client.queues.calendar,
				account,
				await client.calendarCollection.listByAccountConfig(accountConfigId),
				Date.now(),
			),
		{
			source: "sign_in",
			message: "Failed to enqueue SYNC_CALENDAR after a sign-in (best-effort)",
			ids: { accountId },
		},
	);
};

/**
 * Test connectivity for an account that signs in with a provider.
 *
 * Mints an access token from the stored refresh token via
 * resolveConnectionCredentials (the single authType branch), then runs the
 * IMAP — and, when configured, SMTP — connection tests with those credentials.
 *
 * A revoked / expired refresh token surfaces as RefreshTokenError; the
 * reauth-required case is mapped to the distinct `reauth_required` error code
 * so the UI can route the user into the OAuth re-auth flow.
 */
const testOAuthConnection = async (
	providers: ProviderList,
	existingAccount: AccountItem,
	account: IAccountRepository,
	secrets: SecretsService,
	mailTransports: MailTransports,
): Promise<TestConnectionResponse> => {
	let resolution: Awaited<ReturnType<typeof resolveConnectionCredentials>>;
	try {
		resolution = await resolveConnectionCredentials(existingAccount, {
			secrets,
			tokenService: createAccessTokenService(providers),
			persistRotatedToken: async (id, encryptedHash, updatedAt) => {
				await account.update(id, {
					oauthRefreshTokenHash: encryptedHash,
					oauthTokenUpdatedAt: updatedAt,
				});
			},
		});
	} catch (err) {
		if (
			err instanceof RefreshTokenError &&
			err.error.kind === "reauth-required"
		) {
			return {
				imapSuccess: false,
				imapError: "reauth_required",
				smtpSuccess: undefined,
			};
		}
		throw err;
	}

	if (resolution.status === "missing") {
		return {
			imapSuccess: false,
			imapError: "oauth_not_configured",
			smtpSuccess: undefined,
		};
	}
	return testMailLogins(
		mailTransports,
		existingAccount,
		resolution.credentials,
	);
};

/** The account of this person that has only a calendar, so its mail can join it. */
const calendarOnlyAccount = (
	accounts: readonly AccountItem[],
	address: string,
	listed: readonly ListedProvider[],
): AccountItem | undefined =>
	accounts.find((account) => {
		const key = signInProviderOf(account);
		const provider = listed.find(
			(entry) => entry.provider.key === key,
		)?.provider;
		return (
			provider &&
			!account.deletedAt &&
			bringsNoMail(provider, account) &&
			hasAddress(account, provider, address)
		);
	});

/** The account that reads the same mailbox through a sign-in, also with its address spelled in another way. */
const signedInMailbox = (
	accounts: readonly AccountItem[],
	{ imapHost, username }: Pick<AccountItem, "imapHost" | "username">,
	listed: readonly ListedProvider[],
): AccountItem | undefined =>
	accounts.find((account) =>
		listed.some(
			({ provider }) =>
				provider.key === signInProviderOf(account) &&
				!account.deletedAt &&
				isMailServerOf(provider, imapHost) &&
				provider.signIn.sameMailbox(account.username, username),
		),
	);

export const createAccountFor = async (
	client: RemitClient<"sync">,
	accountConfigId: string,
	input: CreateAccountInput,
): Promise<AccountResponse> => {
	// OAuth accounts must be created via the dedicated connect flow
	assertNotOAuthCreate(input.authType);

	// Password accounts require a non-empty password
	assertPasswordProvided(input.authType, input.password);

	const syncedServices = resolveSyncedServices(
		{ authType: AccountAuthType.Password, provider: "", grantedScopes: [] },
		input.syncedServices ?? [AccountService.Mail],
		undefined,
	);

	const { account, accountConfig, accountSetting, secrets } = client;

	await ensureAccountConfig(accountConfig, accountConfigId);

	// Reject re-onboarding the same mailbox-in-the-same-place. Message
	// identity is account-scoped (#633), so duplicate onboards are no longer
	// incidentally deduped — this is the explicit replacement (#635).
	const existingAccounts =
		await account.listAllByAccountConfig(accountConfigId);
	const username = input.username ?? input.email;
	const listed = await client.providers();
	const calendarOnly = calendarOnlyAccount(
		existingAccounts,
		username.includes("@") ? username : input.email,
		listed,
	);
	const others = existingAccounts.filter(
		(existing) => existing !== calendarOnly,
	);
	const mailbox = { imapHost: input.imapHost, username };
	assertNoDuplicateMailbox(
		others,
		signedInMailbox(others, mailbox, listed) ?? mailbox,
	);

	// biome-ignore lint/style/noNonNullAssertion: guard above ensures password is set for password-auth accounts
	const passwordPayload = await secrets.encrypt(input.password!);
	const passwordHash = JSON.stringify(
		serializeEncryptedPayload(passwordPayload),
	);

	let smtpPasswordHash: string | undefined;
	if (input.smtpPassword) {
		const smtpPayload = await secrets.encrypt(input.smtpPassword);
		smtpPasswordHash = JSON.stringify(serializeEncryptedPayload(smtpPayload));
	}

	const mailLogin = {
		email: input.email,
		username,
		authType: AccountAuthType.Password,
		passwordHash,
		imapHost: input.imapHost,
		imapPort: input.imapPort,
		imapTls: input.imapTls,
		imapStartTls: input.imapStartTls,
		// RFC 032 Tier 2: smtpEnabled is the explicit send-capability marker.
		// Honour an explicit flag from the client; otherwise enable sending when
		// an SMTP host was supplied (the prior implicit behaviour).
		smtpEnabled: input.smtpEnabled ?? Boolean(input.smtpHost),
		// Also when left out, so nothing of the provider's server stays on a row
		// that had only a calendar.
		smtpHost: input.smtpHost ?? "",
		smtpPort: input.smtpPort ?? 587,
		smtpTls: input.smtpTls ?? false,
		smtpStartTls: input.smtpStartTls ?? false,
		smtpUsername: input.smtpUsername ?? "",
		smtpPasswordHash,
		isActive: true,
		connectionState: ConnectionState.NotAuthenticated,
	};
	const newAccount = calendarOnly
		? await account.updateUnchanged(
				calendarOnly,
				{
					...mailLogin,
					provider: signInProviderOf(calendarOnly),
					syncedServices: orderServices([
						...calendarOnly.syncedServices,
						...syncedServices,
					]),
				},
				smtpPasswordHash ? ["lastError"] : ["lastError", "smtpPasswordHash"],
			)
		: await account.create({ accountConfigId, ...mailLogin, syncedServices });
	if (newAccount === null) {
		throw new ConflictError(
			`The account of ${input.email} changed while you were saving. Nothing was saved. Try again.`,
		);
	}

	// Display name lives in a per-account AccountSetting row (RFC 032), not on
	// the entity. Persist it when supplied so the response and later reads
	// surface it unchanged.
	if (input.displayName !== undefined) {
		await upsertAccountDisplayName(
			accountSetting,
			accountConfigId,
			newAccount.accountId,
			input.displayName,
		);
	}

	await triggerAccountSyncSafe(client, newAccount.accountId);

	return accountResponseFor(client, newAccount);
};

export const testConnectionFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	input: TestConnectionInput,
	providers: ProviderList,
): Promise<TestConnectionResponse> => {
	const { account, secrets, mailTransports } = client;
	let connection = input;

	// Resolve password - use provided password or decrypt stored password
	let imapPassword = input.password;
	let smtpPassword = input.smtpPassword;

	if (!imapPassword && input.accountId) {
		const existingAccount = await account.get(input.accountId);
		unwrap(ownedAccount(existingAccount, accountConfigId, "read"));

		const signInKey = signInProviderOf(existingAccount);
		const signInProvider =
			signInKey && (await providerByKey(providers, signInKey)).provider;
		if (
			!existingAccount.imapHost ||
			(signInProvider && bringsNoMail(signInProvider, existingAccount))
		) {
			throw new BadRequestError(
				`${existingAccount.email} has only a calendar here, so there is no mail server to test.`,
			);
		}

		if (signInProvider) {
			return testOAuthConnection(
				providers,
				existingAccount,
				account,
				secrets,
				mailTransports,
			);
		}

		if (existingAccount.passwordHash) {
			const payload = deserializeEncryptedPayload(
				JSON.parse(existingAccount.passwordHash),
			);
			imapPassword = await secrets.decrypt(payload);
		}
		connection = {
			...input,
			username: existingAccount.username,
			imapHost: existingAccount.imapHost,
			imapPort: existingAccount.imapPort,
			imapTls: existingAccount.imapTls,
			imapStartTls: existingAccount.imapStartTls,
			smtpHost: existingAccount.smtpEnabled
				? existingAccount.smtpHost
				: undefined,
			smtpPort: existingAccount.smtpPort,
			smtpTls: existingAccount.smtpTls,
			smtpStartTls: existingAccount.smtpStartTls,
			smtpUsername: existingAccount.smtpUsername,
		};

		// Also get SMTP password if needed and available
		if (!smtpPassword && existingAccount.smtpPasswordHash) {
			const smtpPayload = deserializeEncryptedPayload(
				JSON.parse(existingAccount.smtpPasswordHash),
			);
			smtpPassword = await secrets.decrypt(smtpPayload);
		}
	}

	if (!imapPassword) {
		return {
			imapSuccess: false,
			imapError: "Password required",
			smtpSuccess: undefined,
		};
	}

	const result: TestConnectionResponse = {
		imapSuccess: false,
		smtpSuccess: undefined,
	};

	// Test IMAP connection
	const imapResult = await testImapConnection(
		{
			host: connection.imapHost,
			port: connection.imapPort,
			secure: connection.imapTls,
			user: connection.username,
			credentials: { kind: "password", password: imapPassword },
		},
		mailTransports.imap(connection.imapHost, connection.imapTls),
	);

	result.imapSuccess = imapResult.success;
	if (!imapResult.success) {
		result.imapError = imapResult.error;
	}

	// Test SMTP connection if configured
	if (connection.smtpHost) {
		const smtpResult = await verifySmtpConnection({
			host: connection.smtpHost,
			port: connection.smtpPort ?? 587,
			secure: connection.smtpTls ?? false,
			user: connection.smtpUsername || connection.username,
			credentials: {
				kind: "password",
				password: smtpPassword ?? imapPassword,
			},
			getSocket: mailTransports.smtp,
		});

		result.smtpSuccess = smtpResult.success;
		if (!smtpResult.success) {
			result.smtpError = smtpResult.error;
		}
	}

	return result;
};

const encryptedSecret = async (
	secrets: RemitClient["secrets"],
	plaintext: string | undefined,
): Promise<string | undefined> =>
	plaintext
		? JSON.stringify(
				serializeEncryptedPayload(await secrets.encrypt(plaintext)),
			)
		: undefined;

/**
 * The answer to the question about the classification service, ready to store.
 * It counts only for the service the person saw, so it is refused when another
 * one is set by now.
 */
const outsideClassificationAnswer = async (
	client: RemitClient<never>,
	existing: AccountItem,
	input: UpdateAccountInput,
): Promise<UpsertAccountSettingInput | undefined> => {
	const {
		outsideClassification: answer,
		outsideClassificationBaseUrl: baseUrl,
	} = input;
	if (answer === undefined && baseUrl === undefined) return undefined;
	if (answer === undefined || baseUrl === undefined) {
		throw new BadRequestError(
			"outsideClassification and outsideClassificationBaseUrl go together. Nothing was saved.",
		);
	}
	const provider = await linkedProvider(client.providers, existing);
	const isAsked =
		provider &&
		outsideClassificationOf(existing, provider, [], baseUrl) !==
			OutsideClassification.NotNeeded;
	if (!isAsked) {
		throw new BadRequestError(
			`The mail of ${existing.email} needs no answer about the classification service. Nothing was saved.`,
		);
	}
	const { accountConfigId, accountId } = existing;
	const service = await readResolvedClassification(client, accountConfigId);
	if (service.state !== "Configured" || service.baseUrl.value !== baseUrl) {
		const refusal = new BadRequestError(
			`${baseUrl} is not the classification service that is set now. Nothing was saved.`,
		);
		refusal.publicApiError = { code: "classification_service_changed" };
		throw refusal;
	}
	return {
		accountConfigId,
		name: outsideClassificationName(accountId),
		value: { kind: "Map", value: { answer, baseUrl } },
	};
};

type AccountSettingField =
	| "displayName"
	| "composeLanguages"
	| "muted"
	| "signaturePlainText"
	| "signatureHtml"
	| "outsideClassification"
	| "outsideClassificationBaseUrl";

type AccountEntityField = Exclude<
	keyof UpdateAccountInput,
	| AccountSettingField
	| keyof ServerUpdate["settings"]
	| "password"
	| "smtpPassword"
>;

export const updateAccountFor = async (
	client: RemitClient<"smtp" | "sync">,
	accountConfigId: string,
	accountId: string,
	input: UpdateAccountInput,
): Promise<AccountResponse> => {
	const { account, accountSetting, providers, secrets } = client;

	const existing = await account.get(accountId);
	unwrap(ownedAccount(existing, accountConfigId, "act"));

	const servers = resolveServerUpdate(existing, input);
	const entityFields: { [K in AccountEntityField]: AccountUpdate[K] } = {
		smtpUsername: input.smtpUsername,
		isActive: input.isActive,
		syncedServices:
			input.syncedServices === undefined
				? undefined
				: resolveSyncedServices(
						existing,
						input.syncedServices,
						await linkedProvider(providers, existing),
					),
	};
	const getsMissingPassword =
		Boolean(input.password) && !hasStoredCredential(existing);
	const updates: AccountUpdate = {
		...servers.settings,
		...entityFields,
		passwordHash: await encryptedSecret(secrets, input.password),
		smtpPasswordHash: await encryptedSecret(secrets, input.smtpPassword),
		...(getsMissingPassword && {
			connectionState: ConnectionState.NotAuthenticated,
		}),
	};

	const answer = await outsideClassificationAnswer(client, existing, input);
	const updated = await account.updateUnchanged(existing, updates, [
		...(servers.dropsSmtpPassword ? (["smtpPasswordHash"] as const) : []),
		...(getsMissingPassword ? (["lastError"] as const) : []),
	]);
	if (updated === null) {
		throw new ConflictError(
			`The mail servers, login or password of ${existing.email} changed while you were saving. Nothing was saved. Open the account again, check its settings and save once more.`,
		);
	}
	if (answer) await accountSetting.upsert(answer);
	if (input.password || input.smtpPassword)
		await client.outboxQueue.sendWaitingForPassword(accountId);
	if (getsMissingPassword) await triggerAccountSyncSafe(client, accountId);

	// Display name and the mute flag live in per-account AccountSetting rows
	// (RFC 032), not on the account entity. Display name upserts when supplied;
	// the mute flag follows the address-flag null→remove, object→set semantics
	// (the client populates setAt).
	if (input.displayName !== undefined) {
		await upsertAccountDisplayName(
			accountSetting,
			accountConfigId,
			accountId,
			input.displayName,
		);
	}
	if (input.composeLanguages !== undefined) {
		await writeAccountComposeLanguages(
			accountSetting,
			accountConfigId,
			accountId,
			input.composeLanguages,
		);
	}
	if (Object.hasOwn(input, "muted")) {
		if (input.muted !== undefined) {
			await writeAccountMuted(
				accountSetting,
				accountConfigId,
				accountId,
				input.muted,
			);
		}
	}

	// Signatures live in per-account AccountSetting rows (RFC 032), not on the
	// account entity. Persist each supplied part as a composite-named setting;
	// an empty string is a valid stored value (preserves the prior "set ''
	// stores ''" semantics — it does not delete the row).
	if (
		input.signaturePlainText !== undefined ||
		input.signatureHtml !== undefined
	) {
		await upsertAccountSignature(accountSetting, accountConfigId, accountId, {
			plainText: input.signaturePlainText,
			html: input.signatureHtml,
		});
	}

	return accountResponseFor(client, updated);
};

export const deleteAccountFor = async (
	client: RemitClient<"accountFanout">,
	accountConfigId: string,
	accountId: string,
	confirmation?: string,
): Promise<DeleteAccountResponse> => {
	const { account } = client;

	const existing = await account.get(accountId);
	unwrap(ownedAccount(existing, accountConfigId, "act"));
	if (confirmation !== undefined && confirmation !== existing.email) {
		throw new BadRequestError(
			"The confirmation is not the email address of this account, so nothing was removed.",
		);
	}

	const deletedAt = Date.now();
	await deleteAccount(
		{
			account,
			queue: client.queues.accountFanout,
			log: logger,
		},
		existing,
		deletedAt,
	);

	return {
		accountId,
		deletedAt,
		message: "Account marked for deletion. Data cleanup will complete shortly.",
	};
};

/** What goes for good with the sign-in of an account that can do without it. */
export const removableSignInOf = async (
	client: RemitClient<never>,
	accountConfigId: string,
	accountId: string,
): Promise<{ email: string; changeIds: string[] }> => {
	const existing = await client.account.get(accountId);
	unwrap(ownedAccount(existing, accountConfigId, "act"));
	const { email } = existing;
	if (signInProviderOf(existing)) {
		const refusal = new BadRequestError(
			`${email} works through this sign-in alone. Remove the account to take the sign-in away.`,
		);
		refusal.publicApiError = { code: "mail_needs_sign_in" };
		throw refusal;
	}
	const changes = await client.calendarStore.repos.calendarChange.list(
		accountConfigId,
		accountId,
	);
	return { email, changeIds: changes.map(({ changeId }) => changeId) };
};

/**
 * Takes the sign-in off. Throws `CalendarOvertakenError` when somebody edited an
 * event since the open changes were read, also one that already had a change.
 */
export const removeSignIn = async (
	client: RemitClient<never>,
	accountConfigId: string,
	accountId: string,
	changeIds: readonly string[],
): Promise<AccountResponse> => {
	await client.calendarStore.commit([
		{ kind: "RemoveSignIn", accountConfigId, accountId, changeIds },
	]);
	return accountResponseFor(client, await client.account.get(accountId));
};

export const disconnectSignInFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	accountId: string,
	confirmation?: number,
): Promise<AccountResponse> => {
	const { changeIds } = await removableSignInOf(
		client,
		accountConfigId,
		accountId,
	);
	if (confirmation !== undefined && confirmation !== changeIds.length) {
		throw new BadRequestError(
			`The confirmation is not ${changeIds.length}, the number of changes that may not have reached the provider, so nothing was removed.`,
		);
	}
	return removeSignIn(client, accountConfigId, accountId, changeIds);
};
