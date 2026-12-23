import { GetQueueAttributesCommand } from "@aws-sdk/client-sqs";
import { createSqsClient } from "./producer.js";

/**
 * How often the queue delivers a message before it moves it to the dead-letter
 * queue, from the queue's own redrive policy. A queue without one would deliver
 * without end, so it is refused.
 */
export const readDeliveryLimit = async (queueUrl: string): Promise<number> => {
	const { Attributes } = await createSqsClient({ queueUrl }).send(
		new GetQueueAttributesCommand({
			QueueUrl: queueUrl,
			AttributeNames: ["RedrivePolicy"],
		}),
	);
	const policy = Attributes?.RedrivePolicy;
	if (!policy) throw new Error(`${queueUrl} has no redrive policy`);
	return Number(JSON.parse(policy).maxReceiveCount);
};
