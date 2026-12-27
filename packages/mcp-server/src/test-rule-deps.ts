import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "@remit/api-http-client/client/index.js";
import { handlers, publicHandlers } from "@remit/backend/handlers";
import { type ApiConfig, serveApi } from "@remit/backend/serve";
import type { RecordingQueue } from "@remit/data-ports/recording-queue";
import {
	type BodyPartMaterializer,
	type BodySyncCue,
	fifoMailboxManagement,
	MailboxQueueService,
	MessageMoveService,
} from "@remit/mailbox-service";
import {
	rescanServiceFor,
	type Store,
} from "@remit/mailbox-service/test-helpers/test-store";
import type { StorageService } from "@remit/storage-service";
import type { McpDeps } from "./deps.js";
import type { SaveEvent } from "./event-saves.js";
import { createApiClient, createLocalApi } from "./local-api-client.js";

const ORIGIN = "https://reader.remit.test";

const backend = serveApi({ handlers, publicHandlers });

/** Saves events in this process, as the backend does in its own. */
const saveHere =
	(client: McpDeps["client"]): SaveEvent =>
	(request, person, correlationId) =>
		backend.handleFetch(
			request,
			{
				config: testApiConfig(ORIGIN),
				client: async () => client,
				identity: async () => person,
				operator: async () => false,
				peopleDirectory: async () => null,
				connectedApps: async () => null,
			},
			correlationId,
		);

/** The real API over a test store, which the contract tools call. */
export const testApi = (client: McpDeps["client"]): McpDeps["apiClient"] => {
	const serve = createLocalApi(testApiConfig(ORIGIN), client, saveHere(client));
	return (userId) => createApiClient(ORIGIN, serve, userId);
};

export const testApiConfig = (origin: string): ApiConfig => ({
	auth: {
		mode: "BetterAuthJwt",
		contentSigningSecret: "test-content-secret",
		signIn: "Enabled",
		selfSignUp: "Disabled",
	},
	corsAllowedOrigins: [],
	publicOrigin: origin,
	contentDeliveryDomain: origin,
	providers: async () => [],
	selfUpdate: "Disabled",
	updateControlDir: "/tmp/unused",
	commit: "test",
	responseValidation: "Skip",
	textMemoryBytes: 256 * 1024 * 1024,
});

export const ruleDeps = (
	client: McpDeps["client"],
): Pick<
	McpDeps,
	"apiClient" | "client" | "folders" | "moves" | "operatorClient"
> => ({
	apiClient: testApi(client),
	client,
	folders: {
		settleTimeoutMs: 100,
		pollIntervalMs: 10,
		sleep,
	},
	moves: { budgetMs: 100, pollIntervalMs: 10, sleep, now: Date.now },
	operatorClient: () => createClient(),
});

export const testClient = (
	store: Store,
	queue: RecordingQueue,
	storage: StorageService,
	bodySync: BodyPartMaterializer,
	bodySyncQueue: BodySyncCue,
): McpDeps["client"] =>
	({
		...store,
		storage,
		bodySync,
		bodySyncQueue,
		mailboxQueue: new MailboxQueueService({
			mailboxService: store.mailbox,
			messageService: store.message,
			enqueue: fifoMailboxManagement(queue.fifo),
		}),
		messageMove: new MessageMoveService({
			messageService: store.message,
			mailboxService: store.mailbox,
			mailboxSpecialUseService: store.mailboxSpecialUse,
			threadMessageService: store.threadMessage,
			addressService: store.address,
			queue: queue.fifo,
		}),
		rescan: rescanServiceFor(store, storage, queue),
		queues: { accountFanout: queue },
	}) as never;
