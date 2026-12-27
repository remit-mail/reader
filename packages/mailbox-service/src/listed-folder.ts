import type { IMessageRepository } from "@remit/data-ports";
import { NotFoundError } from "@remit/data-ports/errors";

/** The folder in which a person sees a mail. The mail server can still have it in another. */
export const listedFolderOf = async (
	message: Pick<IMessageRepository, "placesOf">,
	messageId: string,
): Promise<string> => {
	const [place] = await message.placesOf([messageId]);
	if (!place) throw new NotFoundError(`Message not found: ${messageId}`);
	return place.listedIn;
};
