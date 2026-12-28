/** Says whose mail a good answer holds. The app reads it before it saves something. */
export const withPartition = (
	response: Response,
	partitionKey: string,
): Response => {
	const copy = new Response(response.body, response);
	copy.headers.delete("X-Remit-Partition");
	if (response.ok) copy.headers.set("X-Remit-Partition", partitionKey);
	return copy;
};
