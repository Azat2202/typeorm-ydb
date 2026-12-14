import type { DescribeTableResult } from "@ydbjs/api/table"
import type { Entry_Type } from "@ydbjs/api/scheme"
import { TypeORMError } from "../../error/TypeORMError"
import { Table } from "../../schema-builder/table/Table"
import { TableColumn } from "../../schema-builder/table/TableColumn"
import { TableIndex } from "../../schema-builder/table/TableIndex"
import type { YdbDriver } from "./YdbDriver"
import { decodeYdbValue } from "./YdbValueCodec"
import { ydbDefaultSql } from "./YdbSchemaUtils"

/** Metadata RPCs use short-lived Table Service sessions, not Query Service sessions. */
export class YdbSchemaReader {
    constructor(private readonly driver: YdbDriver) {}

    path(name: string): string {
        if (!this.driver.database)
            throw new TypeORMError("YDB: data source is not connected")
        const database = this.driver.database.replace(/\/$/, "")
        const path = name.startsWith("/") ? name : `${database}/${name}`
        if (
            (path !== database && !path.startsWith(database + "/")) ||
            path.split("/").some((part) => part === "." || part === "..")
        )
            throw new TypeORMError(
                `YDB: schema path must be inside ${database}: ${name}`,
            )
        return path.replaceAll(/\/{2,}/g, "/").replace(/\/$/, "")
    }

    relative(name: string): string {
        return this.path(name).slice(
            this.driver.database!.replace(/\/$/, "").length + 1,
        )
    }

    private get signal(): AbortSignal {
        return AbortSignal.timeout(this.driver.options.connectTimeout ?? 10000)
    }

    private get scheme(): any {
        if (!this.driver.ydb)
            throw new TypeORMError("YDB: data source is not connected")
        return this.driver.ydb.createClient(
            this.driver.ydbScheme.SchemeServiceDefinition,
        )
    }

    private unpack(response: any, schema?: any): any {
        const operation = response.operation
        if (!operation?.ready)
            throw new TypeORMError(
                "YDB: schema operation did not complete synchronously",
            )
        this.driver.checkStatus(operation)
        if (!schema) return
        if (
            !operation.result ||
            operation.result.typeUrl.split("/").pop() !== schema.typeName
        )
            throw new TypeORMError("YDB: missing or unexpected schema result")
        return this.driver.ydbProtobuf.fromBinary(
            schema,
            operation.result.value,
        )
    }

    async entry(name: string): Promise<any | undefined> {
        const response = await this.scheme.describePath(
            { path: this.path(name), operationParams: { operationMode: 1 } },
            { signal: this.signal },
        )
        // Only a missing-path SCHEME_ERROR means absence. Do not suppress
        // other schema, authorization, availability or transport failures.
        const operation = response.operation
        if (
            operation?.ready &&
            operation.status === this.driver.ydbStatus.SCHEME_ERROR &&
            this.missingPath(operation.issues)
        )
            return undefined
        return this.unpack(
            response,
            this.driver.ydbScheme.DescribePathResultSchema,
        ).self
    }

    private missingPath(issues: any[]): boolean {
        return issues.some(
            (issue) =>
                /(?:path.*(?:does not exist|not exist|not found)|(?:unknown|unresolved) path)/i.test(
                    issue.message,
                ) || this.missingPath(issue.issues ?? []),
        )
    }

    async entries(
        names?: string[],
    ): Promise<{ name: string; type: Entry_Type }[]> {
        if (names) {
            const result: { name: string; type: Entry_Type }[] = []
            for (const name of [
                ...new Set(names.map((name) => this.relative(name))),
            ]) {
                const entry = await this.entry(name)
                if (entry) result.push({ name, type: entry.type })
            }
            return result
        }
        const result: { name: string; type: Entry_Type }[] = []
        const walk = async (directory: string) => {
            const response = await this.scheme.listDirectory(
                {
                    path: this.path(directory),
                    operationParams: { operationMode: 1 },
                },
                { signal: this.signal },
            )
            const listing = this.unpack(
                response,
                this.driver.ydbScheme.ListDirectoryResultSchema,
            )
            for (const entry of listing.children) {
                if (entry.name.startsWith(".")) continue
                const name = directory
                    ? `${directory}/${entry.name}`
                    : entry.name
                if (entry.type === this.driver.ydbScheme.Entry_Type.DIRECTORY)
                    await walk(name)
                else result.push({ name, type: entry.type })
            }
        }
        await walk("")
        return result
    }

    async tables(names?: string[]): Promise<Table[]> {
        const entries = (await this.entries(names)).filter(
            (entry) => entry.type === this.driver.ydbScheme.Entry_Type.TABLE,
        )
        if (!entries.length) return []
        const api = this.driver.ydbTable
        const client: any = this.driver.ydb!.createClient(
            api.TableServiceDefinition,
        )
        const created = this.unpack(
            await client.createSession(
                { operationParams: { operationMode: 1 } },
                { signal: this.signal },
            ),
            api.CreateSessionResultSchema,
        )
        const sessionId = created.sessionId
        if (!sessionId)
            throw new TypeORMError("YDB: missing Table Service session id")
        const node = /[?&]node_id=(\d+)/.exec(sessionId)
        let pinned = client
        try {
            if (node)
                pinned = this.driver.ydb!.createClient(
                    api.TableServiceDefinition,
                    BigInt(node[1]),
                )
            const tables: Table[] = []
            for (const entry of entries) {
                const description = this.unpack(
                    await pinned.describeTable(
                        {
                            sessionId,
                            path: this.path(entry.name),
                            operationParams: { operationMode: 1 },
                        },
                        { signal: this.signal },
                    ),
                    api.DescribeTableResultSchema,
                )
                tables.push(this.table(entry.name, description))
            }
            return tables
        } finally {
            try {
                this.unpack(
                    await pinned.deleteSession(
                        { sessionId, operationParams: { operationMode: 1 } },
                        { signal: this.signal },
                    ),
                )
            } catch (error) {
                this.driver.dataSource.logger.log(
                    "warn",
                    `YDB Table Service session cleanup failed: ${error}`,
                )
            }
        }
    }

    private table(name: string, description: DescribeTableResult): Table {
        const indices = description.indexes.map(
            (index) =>
                new TableIndex({
                    name: index.name,
                    columnNames: index.indexColumns,
                    isUnique: index.type.case === "globalUniqueIndex",
                }),
        )
        const columns = description.columns.map((column) => {
            let type = column.type!
            const optional = type.type.case === "optionalType"
            if (type.type.case === "optionalType") type = type.type.value.item!
            let name: string
            let precision: number | undefined
            let scale: number | undefined
            if (type.type.case === "decimalType") {
                name = "Decimal"
                precision = type.type.value.precision
                scale = type.type.value.scale
            } else if (type.type.case === "typeId") {
                name = this.driver.normalizeType({
                    type: this.driver.ydbValueApi.Type_PrimitiveTypeId[
                        type.type.value
                    ].replaceAll("_", ""),
                })
            } else
                throw new TypeORMError(
                    `YDB: unsupported schema column type in ${column.name}`,
                )
            const generated = column.defaultValue.case === "fromSequence"
            let defaultSql: string | undefined
            if (column.defaultValue.case === "fromLiteral") {
                const literal = column.defaultValue.value
                const value = decodeYdbValue(
                    literal.value!,
                    literal.type!,
                    this.driver.ydbValueApi,
                    this.driver.ydbValueModules,
                )
                defaultSql = ydbDefaultSql(value, {
                    type: name,
                    precision,
                    scale,
                })
            }
            return new TableColumn({
                name: column.name,
                type: name,
                precision,
                scale,
                isNullable:
                    column.notNull === undefined ? optional : !column.notNull,
                isPrimary: description.primaryKey.includes(column.name),
                isGenerated: generated,
                generationStrategy: generated ? "increment" : undefined,
                default: defaultSql,
                isUnique: indices.some(
                    (index) =>
                        index.isUnique &&
                        index.columnNames.length === 1 &&
                        index.columnNames[0] === column.name,
                ),
            })
        })
        // Table.primaryColumns derives its order from columns. Preserve the
        // server's key order, not the unrelated physical column order.
        columns.sort((a, b) => {
            const ai = description.primaryKey.indexOf(a.name)
            const bi = description.primaryKey.indexOf(b.name)
            return (
                (ai < 0 ? description.primaryKey.length : ai) -
                (bi < 0 ? description.primaryKey.length : bi)
            )
        })
        return new Table({ name, columns, indices })
    }
}
