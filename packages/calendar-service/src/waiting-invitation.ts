/** No provider has a colon in the id of an event. */
const WAITING = "invitation:";

/**
 * The name of an invitation in a connected calendar while Remit doesn't know the
 * event at the provider yet. The provider can hide it until the person answers.
 * It stands in for the event and holds the answer, until the sending job finds
 * the event and puts the answer there.
 *
 * Nothing of a change under such a name ever left for the provider. When that
 * change is `Refused`, the provider can't pass the answer on.
 */
export const waitingInvitationName = (icalUid: string): string =>
	`${WAITING}${icalUid}`;

export const isWaitingInvitation = (resourceName: string): boolean =>
	resourceName.startsWith(WAITING);
