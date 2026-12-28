/** Says whose mail a good answer holds. The app reads it before it saves something. */
export const PARTITION_HEADER = "X-Remit-Partition";

/** Says which build a host serves, on every answer. An open tab of another build is old. */
export const BUILD_HEADER = "X-Remit-Build";

export const withPartition = (
	response: Response,
	partitionKey: string,
): Response => {
	const copy = new Response(response.body, response);
	copy.headers.delete(PARTITION_HEADER);
	if (response.ok) copy.headers.set(PARTITION_HEADER, partitionKey);
	return copy;
};
