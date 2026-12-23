export type {
	AppendSentMessageEvent,
	SendMessageEvent,
	SmtpEvent,
} from "./events.js";
export type { AttachmentReader } from "./handlers/attachment-storage.js";
export {
	handleDeadSendMessage,
	handleSendMessage,
	type SendMessageContext,
} from "./handlers/send-message.js";
export type { SendTurns } from "./handlers/send-turns.js";
export type { SmtpDataPorts } from "./ports.js";
