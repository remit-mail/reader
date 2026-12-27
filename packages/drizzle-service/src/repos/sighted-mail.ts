import type { SightedMailWrite } from "@remit/data-ports";
import {
	and,
	eq,
	getTableColumns,
	type InferInsertModel,
	is,
	SQL,
	sql,
} from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { SqliteBatchItem } from "../batch.js";
import type { RepositoryDb } from "../db.js";
import {
	bodyPartId as deriveBodyPartId,
	bodyPartParameterId as deriveBodyPartParameterId,
	envelopeAddressId as deriveEnvelopeAddressId,
	envelopeId as deriveEnvelopeId,
	messageReferenceId as deriveMessageReferenceId,
} from "../id.js";
import {
	bodyPartParameterTable,
	bodyPartTable,
	envelopeAddressTable,
	envelopeTable,
	messageReferenceTable,
} from "../schema/message-data.js";

/** An INSERT of these rows that writes none of them unless `guard` holds. */
export const insertWhere = <T extends SQLiteTable>(
	db: RepositoryDb,
	table: T,
	rows: readonly InferInsertModel<T>[],
	guard: SQL,
) => {
	const columns = Object.entries(getTableColumns(table));
	const cells = rows.map((row) =>
		columns.map(([name, column]) => {
			const value = Reflect.get(row, name) ?? column.default;
			return value === undefined || value === null
				? null
				: column.mapToDriverValue(value);
		}),
	);
	const picked = sql.raw(columns.map((_, i) => `value->>${i}`).join(", "));
	return db
		.insert(table)
		.select(
			sql`select ${picked} from json_each(${JSON.stringify(cells)}) where ${guard}`,
		);
};

/** The same for one row whose values the statement can look up itself. */
export const insertRowWhere = <T extends SQLiteTable>(
	db: RepositoryDb,
	table: T,
	row: {
		[K in keyof InferInsertModel<T>]: InferInsertModel<T>[K] | SQL;
	},
	guard: SQL,
) => {
	const cells = Object.entries(getTableColumns(table)).map(([name, column]) => {
		const value: unknown = Reflect.get(row, name) ?? column.default ?? null;
		return is(value, SQL) ? value : sql.param(value, column);
	});
	return db
		.insert(table)
		.select(sql`select ${sql.join(cells, sql`, `)} where ${guard}`);
};

/**
 * The MIME walker assigns synthetic partPaths for nodes imapflow returns
 * without a `part` field (e.g. the inner body of a message/rfc822 attachment),
 * which can produce the same derived id twice. The last one wins.
 */
const uniqueById = <T>(rows: readonly T[], idOf: (row: T) => string): T[] => [
	...new Map(rows.map((row) => [idOf(row), row])).values(),
];

/**
 * The statements that store what a sighting says about a mail beside its
 * message row, each of which holds only while `guard` does.
 */
export const sightedMailStatements = (
	db: RepositoryDb,
	{
		message: { messageId },
		envelope,
		references,
		addresses,
		bodyParts,
	}: SightedMailWrite,
	guard: SQL,
	now: number,
): SqliteBatchItem[] => {
	const envelopeId = deriveEnvelopeId(messageId);
	const stamps = { createdAt: now, updatedAt: now };
	const facts = {
		dateValue: envelope.dateValue,
		dateRaw: envelope.dateRaw,
		subject: envelope.subject,
		messageIdValue: envelope.messageIdValue,
	};
	const statements: SqliteBatchItem[] = [
		insertWhere(
			db,
			envelopeTable,
			[{ ...facts, envelopeId, messageId, ...stamps }],
			guard,
		).onConflictDoUpdate({
			target: envelopeTable.envelopeId,
			set: {
				dateValue: sql`excluded.date_value`,
				dateRaw: sql`excluded.date_raw`,
				subject: sql`excluded.subject`,
				messageIdValue: sql`excluded.message_id_value`,
				updatedAt: now,
			},
		}),
	];

	if (references.length > 0) {
		statements.push(
			db
				.delete(messageReferenceTable)
				.where(and(eq(messageReferenceTable.messageId, messageId), guard)),
			insertWhere(
				db,
				messageReferenceTable,
				references.map((reference) => ({
					...reference,
					messageReferenceId: deriveMessageReferenceId(
						messageId,
						reference.referenceType,
						reference.referenceOrder,
					),
					messageId,
					envelopeId,
					...stamps,
				})),
				guard,
			),
		);
	}

	if (addresses.length > 0) {
		statements.push(
			insertWhere(
				db,
				envelopeAddressTable,
				addresses.map((address) => ({
					...address,
					envelopeAddressId: deriveEnvelopeAddressId(
						messageId,
						address.addressRole,
						address.addressOrder,
					),
					messageId,
					...stamps,
				})),
				guard,
			).onConflictDoNothing(),
		);
	}

	if (bodyParts.length > 0) {
		const parts = bodyParts.map(
			({ parentPartPath, parameters: _, ...part }) => ({
				...part,
				bodyPartId: deriveBodyPartId(messageId, part.partPath),
				messageId,
				parentBodyPartId:
					parentPartPath === null
						? undefined
						: deriveBodyPartId(messageId, parentPartPath),
				...stamps,
			}),
		);
		statements.push(
			insertWhere(
				db,
				bodyPartTable,
				uniqueById(parts, (part) => part.bodyPartId),
				guard,
			).onConflictDoUpdate({
				target: bodyPartTable.bodyPartId,
				set: { updatedAt: now },
			}),
		);
	}

	const parameters = bodyParts.flatMap((part) =>
		part.parameters.map((parameter) => ({
			...parameter,
			bodyPartParameterId: deriveBodyPartParameterId(
				messageId,
				part.partPath,
				parameter.parameterName,
			),
			messageId,
			bodyPartId: deriveBodyPartId(messageId, part.partPath),
			...stamps,
		})),
	);
	if (parameters.length > 0) {
		statements.push(
			insertWhere(
				db,
				bodyPartParameterTable,
				uniqueById(parameters, (parameter) => parameter.bodyPartParameterId),
				guard,
			).onConflictDoUpdate({
				target: bodyPartParameterTable.bodyPartParameterId,
				set: { updatedAt: now },
			}),
		);
	}
	return statements;
};
