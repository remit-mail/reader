import type {
	CalendarCollectionItem,
	CalendarCommitReport,
	CalendarRepositories,
	CalendarWrite,
	ICalendarStore,
	ICalendarSuggestionRepository,
	RequireConnectedCalendarWrite,
	SettleCalendarSuggestionWrite,
} from "@remit/data-ports";
import {
	connectedCalendarUrlSegment,
	deriveCalendarId,
	deriveCalendarObjectId,
} from "@remit/data-ports/id";
import {
	AccountAuthType,
	AccountService,
	CalendarSource,
} from "@remit/domain-enums";
import {
	and,
	eq,
	exists,
	isNull,
	like,
	lt,
	notExists,
	type SQL,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import type { SqliteBatchItem, WriteBatch } from "../batch.js";
import { chunkRows } from "../bound-parameters.js";
import type { RepositoryDb, SqliteStore } from "../db.js";
import {
	accountConfigTable,
	accountTable,
} from "../schema/i4-account-config.js";
import {
	calendarChangeTable,
	calendarEventIndexTable,
	calendarObjectTable,
	calendarTable,
} from "../schema.js";
import { CalendarChangeRepo } from "./calendar-change.js";
import { CalendarCollectionRepo } from "./calendar-collection.js";
import { CalendarEventIndexRepo } from "./calendar-event-index.js";
import { CalendarFeedTokenRepo } from "./calendar-feed-token.js";
import { CalendarObjectRepo } from "./calendar-object.js";
import {
	deleteCalendars,
	deleteCalendarsOfAccount,
	guard,
	requireSeenChanges,
	throwOvertaken,
} from "./connected-calendars.js";
import { keptConfigExists } from "./still-there.js";

type DB = RepositoryDb;

type CalendarBatchWrite = Exclude<CalendarWrite, SettleCalendarSuggestionWrite>;

const isSettlement = (
	write: CalendarWrite,
): write is SettleCalendarSuggestionWrite => write.kind === "SettleSuggestion";

const isBatchWrite = (write: CalendarWrite): write is CalendarBatchWrite =>
	!isSettlement(write);

export class DrizzleCalendarStore implements ICalendarStore {
	readonly repos: CalendarRepositories;

	private readonly db: DB;
	private readonly batch: WriteBatch;
	private readonly maxBoundParameters: number;

	constructor(
		store: SqliteStore<Record<string, unknown>>,
		calendarSuggestion: ICalendarSuggestionRepository,
	) {
		this.db = store.db;
		this.batch = store.batch;
		this.maxBoundParameters = store.maxBoundParameters;
		this.repos = {
			calendarCollection: new CalendarCollectionRepo(store.db),
			calendarObject: new CalendarObjectRepo(store.db),
			calendarEventIndex: new CalendarEventIndexRepo(store),
			calendarSuggestion,
			calendarFeedToken: new CalendarFeedTokenRepo(store.db),
			calendarChange: new CalendarChangeRepo(store.db),
		};
	}

	async commit(
		writes: readonly CalendarWrite[],
	): Promise<CalendarCommitReport> {
		const items: SqliteBatchItem[] = [];
		const reprojections: { at: number; calendarObjectId: string }[] = [];
		for (const write of writes.filter(isBatchWrite)) {
			items.push(...this.statements(write));
			if (write.kind === "ReprojectObject") {
				reprojections.push({
					at: items.length - 1,
					calendarObjectId: deriveCalendarObjectId(
						write.object.calendarId,
						write.object.resourceName,
					),
				});
			}
		}
		const results: readonly unknown[] =
			await this.batch(items).catch(throwOvertaken);
		const staleReprojections = reprojections
			.filter(({ at }) => {
				const written = results[at];
				return Array.isArray(written) && written.length === 0;
			})
			.map(({ calendarObjectId }) => calendarObjectId);
		for (const write of writes.filter(isSettlement)) {
			await this.repos.calendarSuggestion.settle(
				write.accountConfigId,
				write.suggestionId,
				write.settle,
			);
		}
		return { staleReprojections };
	}

	private collection(accountConfigId: string, calendarId: string) {
		return and(
			eq(calendarTable.accountConfigId, accountConfigId),
			eq(calendarTable.calendarId, calendarId),
		);
	}

	/**
	 * The sequence the bump just wrote, read inside the batch. A collection that
	 * is gone yields NULL, which the NOT NULL column refuses, so the whole batch
	 * fails rather than storing an orphan.
	 */
	private bumpedSequence(accountConfigId: string, calendarId: string) {
		return sql<number>`(${this.db
			.select({ syncSequence: calendarTable.syncSequence })
			.from(calendarTable)
			.where(this.collection(accountConfigId, calendarId))})`;
	}

	private bump(accountConfigId: string, calendarId: string): SqliteBatchItem {
		return this.db
			.update(calendarTable)
			.set({
				syncSequence: sql`${calendarTable.syncSequence} + 1`,
				updatedAt: Date.now(),
			})
			.where(this.collection(accountConfigId, calendarId));
	}

	private guard(condition: SQL | undefined): SqliteBatchItem {
		return guard(this.db, condition);
	}

	private syncingAccount(
		accountConfigId: string,
		accountId: string | SQLWrapper,
		refreshTokenHash?: string,
	) {
		return exists(
			this.db
				.select({ accountId: accountTable.accountId })
				.from(accountTable)
				.where(
					and(
						eq(accountTable.accountId, accountId),
						eq(accountTable.accountConfigId, accountConfigId),
						isNull(accountTable.deletedAt),
						like(accountTable.syncedServices, `%"${AccountService.Calendar}"%`),
						refreshTokenHash === undefined
							? undefined
							: eq(accountTable.oauthRefreshTokenHash, refreshTokenHash),
					),
				),
		);
	}

	private changesOf({
		accountConfigId,
		calendarId,
	}: Pick<CalendarCollectionItem, "accountConfigId" | "calendarId">) {
		return and(
			eq(calendarChangeTable.accountConfigId, accountConfigId),
			eq(calendarChangeTable.calendarId, calendarId),
		);
	}

	private change(accountConfigId: string, calendarObjectId: string) {
		return and(
			eq(calendarChangeTable.accountConfigId, accountConfigId),
			eq(calendarChangeTable.calendarObjectId, calendarObjectId),
		);
	}

	private asRead({
		calendar,
		fetchedAt,
		withoutChanges,
		refreshTokenHash,
	}: RequireConnectedCalendarWrite) {
		return exists(
			this.db
				.select({ calendarId: calendarTable.calendarId })
				.from(calendarTable)
				.where(
					and(
						this.collection(calendar.accountConfigId, calendar.calendarId),
						eq(calendarTable.createdAt, calendar.createdAt),
						eq(calendarTable.timezone, calendar.timezone),
						eq(calendarTable.subscriptionEnabled, calendar.subscriptionEnabled),
						this.syncingAccount(
							calendar.accountConfigId,
							calendarTable.accountId,
							refreshTokenHash,
						),
						fetchedAt === undefined
							? undefined
							: and(
									eq(calendarTable.syncCursor, calendar.syncCursor),
									eq(
										calendarTable.subscriptionFetchedAt,
										calendar.subscriptionFetchedAt,
									),
									lt(calendarTable.subscriptionFetchedAt, fetchedAt),
								),
						withoutChanges
							? notExists(
									this.db
										.select({ id: calendarChangeTable.changeId })
										.from(calendarChangeTable)
										.where(this.changesOf(calendar)),
								)
							: undefined,
					),
				),
		);
	}

	private clearOccurrences(
		calendarId: string,
		calendarObjectId: string,
	): SqliteBatchItem {
		return this.db
			.delete(calendarEventIndexTable)
			.where(
				and(
					eq(calendarEventIndexTable.calendarId, calendarId),
					eq(calendarEventIndexTable.calendarObjectId, calendarObjectId),
				),
			);
	}

	private statements(write: CalendarBatchWrite): SqliteBatchItem[] {
		const now = Date.now();
		switch (write.kind) {
			case "PutObject": {
				const { calendarId, resourceName } = write.object;
				const calendarObjectId = deriveCalendarObjectId(
					calendarId,
					resourceName,
				);
				const syncSequence = this.bumpedSequence(
					write.accountConfigId,
					calendarId,
				);
				const items: SqliteBatchItem[] = [
					...(write.isNew
						? this.statements({
								kind: "RequireEvent",
								accountConfigId: write.accountConfigId,
								calendarObjectId,
								object: null,
								change: null,
							})
						: []),
					this.bump(write.accountConfigId, calendarId),
					this.db
						.insert(calendarObjectTable)
						.values({
							...write.object,
							calendarObjectId,
							syncSequence,
							createdAt: now,
							updatedAt: now,
						})
						.onConflictDoUpdate({
							target: calendarObjectTable.calendarObjectId,
							set: { ...write.object, syncSequence, updatedAt: now },
						}),
					this.clearOccurrences(calendarId, calendarObjectId),
				];
				const occurrences = write.occurrences.map((occurrence) => ({
					...occurrence,
					calendarId,
					calendarObjectId,
					createdAt: now,
					updatedAt: now,
				}));
				return [
					...items,
					...chunkRows(
						calendarEventIndexTable,
						occurrences,
						this.maxBoundParameters,
					).map((slice) =>
						this.db.insert(calendarEventIndexTable).values(slice),
					),
				];
			}
			case "ReprojectObject": {
				const { calendarId, resourceName } = write.object;
				const calendarObjectId = deriveCalendarObjectId(
					calendarId,
					resourceName,
				);
				// Every statement reads the object it rewrites at the version the
				// caller read, so a resource edited or deleted since writes nothing.
				// The object's own update runs last, so the occurrence statements still
				// see that version, and it returns the row it wrote, so the commit can
				// tell a stale read from a written one.
				const asRead = and(
					eq(calendarObjectTable.calendarObjectId, calendarObjectId),
					eq(calendarObjectTable.etag, write.readEtag),
				);
				const unchanged = exists(
					this.db
						.select({ id: calendarObjectTable.calendarObjectId })
						.from(calendarObjectTable)
						.where(asRead),
				);
				const value = <T>(field: T, name: string) => sql<T>`${field}`.as(name);
				return [
					this.bump(write.accountConfigId, calendarId),
					this.db
						.delete(calendarEventIndexTable)
						.where(
							and(
								eq(calendarEventIndexTable.calendarId, calendarId),
								eq(calendarEventIndexTable.calendarObjectId, calendarObjectId),
								unchanged,
							),
						),
					...write.occurrences.map((occurrence) =>
						this.db.insert(calendarEventIndexTable).select(
							this.db
								.select({
									calendarId: value(calendarId, "calendar_id"),
									calendarObjectId: value(
										calendarObjectId,
										"calendar_object_id",
									),
									recurrenceId: value(occurrence.recurrenceId, "recurrence_id"),
									startAt: value(occurrence.startAt, "start_at"),
									endAt: value(occurrence.endAt, "end_at"),
									allDay: value(occurrence.allDay ? 1 : 0, "all_day"),
									summary: value(occurrence.summary, "summary"),
									status: value(occurrence.status, "status"),
									transparency: value(occurrence.transparency, "transparency"),
									createdAt: value(now, "created_at"),
									updatedAt: value(now, "updated_at"),
								})
								.from(calendarObjectTable)
								.where(asRead),
						),
					),
					this.db
						.update(calendarObjectTable)
						.set({
							...write.object,
							syncSequence: this.bumpedSequence(
								write.accountConfigId,
								calendarId,
							),
							updatedAt: now,
						})
						.where(asRead)
						.returning({ id: calendarObjectTable.calendarObjectId }),
				];
			}
			case "DeleteObject":
				return [
					this.clearOccurrences(write.calendarId, write.calendarObjectId),
					this.db
						.delete(calendarObjectTable)
						.where(
							and(
								eq(calendarObjectTable.calendarId, write.calendarId),
								eq(
									calendarObjectTable.calendarObjectId,
									write.calendarObjectId,
								),
							),
						),
					this.bump(write.accountConfigId, write.calendarId),
				];
			case "UpdateCollection":
				return [
					this.db
						.update(calendarTable)
						.set({ ...write.patch, updatedAt: now })
						.where(this.collection(write.accountConfigId, write.calendarId)),
				];
			case "RequireSubscription":
				return [
					this.guard(
						exists(
							this.db
								.select({ calendarId: calendarTable.calendarId })
								.from(calendarTable)
								.where(
									and(
										this.collection(write.accountConfigId, write.calendarId),
										eq(calendarTable.createdAt, write.createdAt),
										eq(calendarTable.subscriptionEnabled, true),
										eq(calendarTable.syncSequence, write.syncSequence),
										eq(
											calendarTable.subscriptionFetchedAt,
											write.subscriptionFetchedAt,
										),
									),
								),
						),
					),
				];
			case "ConnectCalendar": {
				const { accountConfigId, accountId, remoteCalendarId } = write.calendar;
				const urlSegment = connectedCalendarUrlSegment(
					accountId,
					remoteCalendarId,
				);
				return [
					this.guard(this.syncingAccount(accountConfigId, accountId)),
					this.db
						.insert(calendarTable)
						.values({
							...write.calendar,
							calendarId: deriveCalendarId(accountConfigId, urlSegment),
							urlSegment,
							source: CalendarSource.Connected,
							createdAt: now,
							updatedAt: now,
						})
						.onConflictDoNothing({ target: calendarTable.calendarId }),
				];
			}
			case "RequireConnectedCalendar": {
				const { accountConfigId, calendarId } = write.calendar;
				const guard = this.guard(this.asRead(write));
				if (write.fetchedAt === undefined) return [guard];
				return [
					guard,
					this.db
						.update(calendarTable)
						.set({ subscriptionFetchedAt: write.fetchedAt })
						.where(this.collection(accountConfigId, calendarId)),
				];
			}
			case "RequireEvent": {
				const { accountConfigId, calendarObjectId, object, change } = write;
				const storedObject = this.db
					.select({ id: calendarObjectTable.calendarObjectId })
					.from(calendarObjectTable)
					.where(
						and(
							eq(calendarObjectTable.calendarObjectId, calendarObjectId),
							object ? eq(calendarObjectTable.etag, object.etag) : undefined,
						),
					);
				const storedChange = this.db
					.select({ id: calendarChangeTable.calendarObjectId })
					.from(calendarChangeTable)
					.where(
						and(
							this.change(accountConfigId, calendarObjectId),
							change
								? and(
										eq(calendarChangeTable.changeId, change.changeId),
										eq(calendarChangeTable.updatedAt, change.updatedAt),
									)
								: undefined,
						),
					);
				return [
					this.guard(
						and(
							object ? exists(storedObject) : notExists(storedObject),
							change ? exists(storedChange) : notExists(storedChange),
						),
					),
				];
			}
			case "PutChange": {
				const { accountConfigId, calendarId } = write.change;
				// A calendar that is gone yields NULL here, which fails the batch.
				const accountId = sql<string>`(${this.db
					.select({ accountId: calendarTable.accountId })
					.from(calendarTable)
					.where(this.collection(accountConfigId, calendarId))})`;
				const change = {
					...write.change,
					attempt: write.change.attempt ?? null,
					accountId,
				};
				return [
					this.guard(keptConfigExists(this.db, accountConfigId)),
					this.db
						.insert(calendarChangeTable)
						.values({ ...change, createdAt: now, updatedAt: now })
						.onConflictDoUpdate({
							target: calendarChangeTable.calendarObjectId,
							set: {
								...change,
								updatedAt: sql`max(${now}, ${calendarChangeTable.updatedAt} + 1)`,
							},
						}),
				];
			}
			case "DeleteChange":
				return [
					this.db
						.delete(calendarChangeTable)
						.where(this.change(write.accountConfigId, write.calendarObjectId)),
				];
			case "EmptySyncCursor":
				return [
					this.db
						.update(calendarTable)
						.set({
							syncCursor: "",
							subscriptionFetchedAt: sql`${calendarTable.subscriptionFetchedAt} + 1`,
							updatedAt: now,
						})
						.where(this.collection(write.accountConfigId, write.calendarId)),
				];
			case "DeleteCollection":
				return deleteCalendars(
					this.db,
					this.collection(write.accountConfigId, write.calendarId),
				);
			case "RemoveSignIn": {
				const { accountConfigId, accountId, changeIds } = write;
				const account = and(
					eq(accountTable.accountId, accountId),
					eq(accountTable.accountConfigId, accountConfigId),
					eq(accountTable.authType, AccountAuthType.Password),
					isNull(accountTable.deletedAt),
				);
				return [
					this.guard(
						exists(
							this.db
								.select({ accountId: accountTable.accountId })
								.from(accountTable)
								.where(account),
						),
					),
					...deleteCalendarsOfAccount(
						this.db,
						accountConfigId,
						accountId,
						changeIds,
					),
					this.db
						.update(accountTable)
						.set({
							provider: "",
							providerAccountId: "",
							oauthRefreshTokenHash: null,
							oauthTokenUpdatedAt: null,
							grantedScopes: [],
							syncedServices: [AccountService.Mail],
							updatedAt: now,
						})
						.where(account),
				];
			}
			case "RemoveAccountConfig": {
				const { accountConfigId, changeIds } = write;
				const changes = eq(
					calendarChangeTable.accountConfigId,
					accountConfigId,
				);
				const mark = {
					state: "deleting" as const,
					deletedAt: now,
					updatedAt: now,
				};
				return [
					requireSeenChanges(this.db, changes, changeIds),
					this.db.delete(calendarChangeTable).where(changes),
					this.db
						.insert(accountConfigTable)
						.values({
							accountConfigId,
							userId: accountConfigId,
							createdAt: now,
							...mark,
						})
						.onConflictDoUpdate({
							target: accountConfigTable.accountConfigId,
							set: mark,
						}),
				];
			}
		}
	}
}
