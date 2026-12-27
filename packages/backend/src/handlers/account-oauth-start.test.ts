import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { AccountService } from "@remit/domain-enums";
import { connectProvider, type ProviderList } from "@remit/mail-oauth-service";
import { microsoftPlugin } from "@remit/provider-microsoft";
import type {
	APIGatewayProxyEvent,
	APIGatewayProxyResult,
	Context,
} from "aws-lambda";
import { lambdaHandler } from "../api-fixture.js";
import { testApiConfig } from "../config/test-config.js";
import type { RemitClient } from "../service/data-client.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";

const WEB_ORIGIN = "https://mail.example.com";
const START_PATH = "/accounts/oauth/microsoft/start";

let client: RemitClient;
let cleanup: () => void;

const startRequest = (
	providers: ProviderList,
	body: object = { email: "matthijs@example.com" },
): Promise<APIGatewayProxyResult> =>
	lambdaHandler(
		async () => client,
		testApiConfig({ corsAllowedOrigins: [WEB_ORIGIN], providers }),
	)(
		{
			httpMethod: "POST",
			path: START_PATH,
			headers: {},
			queryStringParameters: null,
			body: JSON.stringify(body),
			requestContext: {
				authorizer: {
					claims: { sub: "cognito-sub", email: "person@example.com" },
				},
			},
		} as unknown as APIGatewayProxyEvent,
		{ awsRequestId: "start", functionName: "test" } as Context,
	);

before(async () => {
	({ client, cleanup } = await createCalendarSqliteClient());
});

after(() => cleanup());

describe("a Microsoft OAuth start on an instance with no Microsoft app", () => {
	it("answers 501 not_configured, a refusal the wizard can show", async () => {
		const response = await startRequest(async () => [
			connectProvider(microsoftPlugin),
		]);

		assert.equal(response.statusCode, 501);
		assert.equal(JSON.parse(response.body).code, "not_configured");
	});
});

describe("a Microsoft OAuth start for a service the operator doesn't offer", () => {
	it("answers 400 service_not_offered", async () => {
		const response = await startRequest(
			async () => [
				connectProvider(microsoftPlugin, {
					clientId: "client-id",
					clientSecret: "client-secret",
					redirectUri: `${WEB_ORIGIN}/accounts/oauth/microsoft/callback`,
					services: [AccountService.Calendar],
				}),
			],
			{ services: [AccountService.Mail, AccountService.Calendar] },
		);

		assert.equal(response.statusCode, 400, response.body);
		const { code, message } = JSON.parse(response.body);
		assert.equal(code, "service_not_offered");
		assert.match(message, /does not offer Mail through Microsoft/);
	});
});
