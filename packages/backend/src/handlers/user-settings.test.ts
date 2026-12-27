import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { UserSettingsResponse } from "@remit/api-openapi-types";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { SpamLabelPlacement } from "@remit/domain-enums";
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import type { RemitClient } from "../service/data-client.js";
import type { QueueName } from "../service/queues.js";
import type { HandlerContext } from "../types.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";
import {
	PersonSettingsOperations,
	UserSettingsOperations,
	updateUserSettingsFor,
} from "./user-settings.js";

let client: RemitClient;
let cleanup: () => void;

before(async () => {
	({ client, cleanup } = await createCalendarSqliteClient());
});

after(() => cleanup());

describe("the default invitation sender", () => {
	it("refuses an account that is not the caller's", async () => {
		const accountConfigId = deriveAccountConfigId("settings-sub-2");
		await client.accountConfig.create({
			accountConfigId,
			userId: "settings-sub-2",
		});
		const refused = await updateUserSettingsFor(
			{
				accountSetting: client.accountSetting,
				accountConfig: client.accountConfig,
				getClassificationDefault: client.getClassificationDefault,
				spamPipeline: client.spam.spamPipeline,
				accounts: client.account,
				secrets: client.secrets,
				label: client.label,
			},
			accountConfigId,
			{ defaultInvitationSenderAccountId: "1".repeat(25) },
		);
		assert.equal(refused.ok, false);
	});
});

describe("the settings of somebody who never added a mailbox", () => {
	const callerOf = (sub: string): HandlerContext<QueueName> => ({
		client,
		config: testApiConfig(),
		operator: true,
		identity: {
			kind: "user",
			accountConfigId: deriveAccountConfigId(sub),
			sub,
			email: `${sub}@example.com`,
		},
	});
	const saving = (userId?: string) =>
		({
			request: {
				params: { userId },
				requestBody: { spamPlacementSpam: SpamLabelPlacement.WarnOnly },
			},
		}) as unknown as Context;

	it("are read before anything is saved, and stay once they are", async () => {
		const caller = callerOf("settings-without-mailbox");
		const read = async () =>
			(await UserSettingsOperations.UserSettingsOperations_getUserSettings(
				saving(),
				caller,
			)) as UserSettingsResponse;
		assert.equal(
			(await read()).spam.spamPlacement,
			SpamLabelPlacement.MoveToSpam,
		);

		await UserSettingsOperations.UserSettingsOperations_updateUserSettings(
			saving(),
			caller,
		);

		assert.equal(
			(await read()).spam.spamPlacement,
			SpamLabelPlacement.WarnOnly,
		);
	});

	it("are not made by an operator", async () => {
		const sub = "settings-of-nobody";

		await assert.rejects(
			async () =>
				PersonSettingsOperations.PersonSettingsOperations_updatePersonSettings(
					saving(sub),
					callerOf("settings-operator"),
				),
			{ statusCode: 404 },
		);

		assert.deepEqual(
			await client.accountConfig.get([deriveAccountConfigId(sub)]),
			[],
		);
	});
});
