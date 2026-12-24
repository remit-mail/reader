import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import {
	type MapperContext,
	type MapperInput,
	type PartStore,
	storeMessageParts,
} from "../body-part-mapper.js";
import { openBuffer } from "../mail-source.js";

/** The parts a mail is split into, by their path and in the order they are listed. */
export const partsOf = async (
	bodyParts: readonly MapperInput[],
	mail: Buffer,
	context?: MapperContext,
): Promise<Map<string, Buffer>> => {
	const parts = new Map<string, Buffer>();
	const store: PartStore = {
		store: async ({ partPath }, content) => {
			if (parts.has(partPath)) throw new Error(`${partPath} is stored twice`);
			parts.set(
				partPath,
				Buffer.isBuffer(content) ? content : await buffer(content),
			);
		},
		open: async (partPath) => {
			const part = parts.get(partPath);
			if (!part) throw new Error(`part ${partPath} is not stored`);
			return Readable.from([part]);
		},
	};
	await storeMessageParts(bodyParts, openBuffer(mail), store, context);
	return new Map(
		bodyParts.flatMap(({ partPath }) => {
			const part = parts.get(partPath);
			return part ? [[partPath, part] as const] : [];
		}),
	);
};
