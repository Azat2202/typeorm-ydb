import type { QueryStats } from "@ydbjs/api/query"
import type { YDBError } from "@ydbjs/error"
import type { ObjectLiteral } from "../../common/ObjectLiteral"
import { NamedPlaceholdersNotSupportedError } from "../../error/NamedPlaceholdersNotSupportedError"
import { QueryFailedError } from "../../error/QueryFailedError"
import { QueryRunnerAlreadyReleasedError } from "../../error/QueryRunnerAlreadyReleasedError"
import { TypeORMError } from "../../error/TypeORMError"
import { TransactionAlreadyStartedError } from "../../error/TransactionAlreadyStartedError"
import { TransactionNotStartedError } from "../../error/TransactionNotStartedError"
import type { ReadStream } from "../../platform/PlatformTools"
import { BaseQueryRunner } from "../../query-runner/BaseQueryRunner"
import { QueryResult } from "../../query-runner/QueryResult"
import type { QueryRunner } from "../../query-runner/QueryRunner"
import { Table } from "../../schema-builder/table/Table"
import type { TableColumn } from "../../schema-builder/table/TableColumn"
import { TableIndex } from "../../schema-builder/table/TableIndex"
import { View } from "../../schema-builder/view/View"
import { Query } from "../../driver/Query"
import { MetadataTableType } from "../types/MetadataTableType"
import { YdbSchemaReader } from "./YdbSchemaReader"
import {
    validateYdbTable,
    validateYdbColumn,
    validateYdbIndex,
} from "./YdbSchemaUtils"
import { Broadcaster } from "../../subscriber/Broadcaster"
import { BroadcasterResult } from "../../subscriber/BroadcasterResult"
import type { ReplicationMode } from "../types/ReplicationMode"
import type { IsolationLevel } from "../types/IsolationLevel"
import { validateIsolationLevel } from "../validate-isolation-level"
import type { YdbDriver } from "./YdbDriver"
import { YdbNotImplementedError } from "./YdbNotImplementedError"
import { executeYdbQuery } from "./YdbQueryExecutor"
import type { YdbSession } from "./YdbSession"
import type { YdbSessionPool } from "./YdbSessionPool"

/**
 * Runs queries on a YDB database.
 */
export class YdbQueryRunner extends BaseQueryRunner implements QueryRunner {
    // -------------------------------------------------------------------------
    // Public Implemented Properties
    // -------------------------------------------------------------------------

    /**
     * Database driver used by connection.
     */
    driver: YdbDriver

    private session?: YdbSession
    private txId?: string
    private transactionError?: Error
    private finishing = false
    private starting?: Promise<void>
    private ending?: Promise<void>
    private releasing?: Promise<void>
    private queryTail: Promise<unknown> = Promise.resolve()
    private executingSession?: YdbSession

    // -------------------------------------------------------------------------
    // Constructor
    // -------------------------------------------------------------------------

    constructor(driver: YdbDriver, mode: ReplicationMode) {
        super()
        this.driver = driver
        this.dataSource = driver.dataSource
        this.mode = mode
        this.broadcaster = new Broadcaster(this)
    }

    // -------------------------------------------------------------------------
    // Public Methods
    // -------------------------------------------------------------------------

    /**
     * Returns the query client of the driver.
     * Queries outside of a transaction are executed on the session pool of the client.
     */
    async connect(): Promise<YdbSessionPool> {
        if (this.isReleased) throw new QueryRunnerAlreadyReleasedError()
        if (!this.driver.client) {
            throw new TypeORMError(`YDB driver is not connected`)
        }

        return this.driver.client
    }

    /**
     * Releases used database connection.
     * You cannot use query runner methods once its released.
     */
    async release(): Promise<void> {
        if (this.releasing) return this.releasing
        this.isReleased = true
        this.releasing = (async () => {
            // Cancel an in-flight query before waiting for its queue to drain.
            await this.executingSession?.close()
            await this.starting?.catch(() => {})
            await this.ending?.catch(() => {})
            await this.queryTail
            const session = this.session
            if (session) {
                try {
                    if (this.txId && session.alive) {
                        await session.run(async () => {
                            const response =
                                await session.client.rollbackTransaction(
                                    { sessionId: session.id, txId: this.txId },
                                    { signal: AbortSignal.timeout(5000) },
                                )
                            this.driver.checkStatus(response)
                        })
                    }
                } catch (error) {
                    this.dataSource.logger.log(
                        "warn",
                        `YDB rollback during release failed: ${error}`,
                        this,
                    )
                } finally {
                    await session.close()
                    this.driver.client?.release(session)
                }
            }
            this.resetTransaction()
        })()
        return this.releasing
    }

    /**
     * Executes a given SQL query.
     *
     * @param query
     * @param parameters
     * @param useStructuredResult
     */
    async query(
        query: string,
        parameters?: any[] | ObjectLiteral,
        useStructuredResult: boolean = false,
    ): Promise<any> {
        if (this.isReleased) throw new QueryRunnerAlreadyReleasedError()
        if (parameters && !Array.isArray(parameters))
            throw new NamedPlaceholdersNotSupportedError()

        await this.connect()

        this.driver.dataSource.logger.logQuery(query, parameters, this)
        await this.broadcaster.broadcast("BeforeQuery", query, parameters)

        const broadcasterResult = new BroadcasterResult()

        try {
            const queryStartTime = Date.now()
            const { resultSets, stats } = await this.executeQuery(
                query,
                parameters ?? [],
            )
            const queryExecutionTime = Date.now() - queryStartTime

            // log slow queries if maxQueryExecution time is set
            const maxQueryExecutionTime =
                this.driver.options.maxQueryExecutionTime
            if (
                maxQueryExecutionTime &&
                queryExecutionTime > maxQueryExecutionTime
            )
                this.driver.dataSource.logger.logQuerySlow(
                    queryExecutionTime,
                    query,
                    parameters,
                    this,
                )

            this.broadcaster.broadcastAfterQueryEvent(
                broadcasterResult,
                query,
                parameters,
                true,
                queryExecutionTime,
                resultSets,
                undefined,
            )

            const result = new QueryResult()
            // rows of a single result set, like in other drivers (query builders read raw[entityIndex])
            result.raw =
                resultSets.length > 1 ? resultSets : (resultSets[0] ?? [])
            result.records = resultSets[0] ?? []
            result.affected = this.countAffectedRows(stats)

            return useStructuredResult ? result : result.records
        } catch (err) {
            const driverError = this.findYdbError(err) ?? err

            this.driver.dataSource.logger.logQueryError(
                driverError,
                query,
                parameters,
                this,
            )
            this.broadcaster.broadcastAfterQueryEvent(
                broadcasterResult,
                query,
                parameters,
                false,
                undefined,
                undefined,
                driverError,
            )
            throw new QueryFailedError(query, parameters, driverError)
        } finally {
            await broadcasterResult.wait()
        }
    }

    // -------------------------------------------------------------------------
    // Not implemented yet
    // -------------------------------------------------------------------------

    async clearDatabase(): Promise<void> {
        throw new YdbNotImplementedError("clearDatabase")
    }

    async startTransaction(isolationLevel?: IsolationLevel): Promise<void> {
        if (this.isReleased) throw new QueryRunnerAlreadyReleasedError()
        if (this.isTransactionActive) throw new TransactionAlreadyStartedError()
        const level =
            isolationLevel ??
            this.dataSource.options.isolationLevel ??
            "SERIALIZABLE"
        validateIsolationLevel(this.driver.supportedIsolationLevels, level)
        this.isTransactionActive = true
        this.transactionError = undefined
        const start = async () => {
            try {
                await this.broadcaster.broadcast("BeforeTransactionStart")
                const pool = await this.connect()
                this.session = await pool.acquire()
                if (this.isReleased) throw new QueryRunnerAlreadyReleasedError()
                const session = this.session
                const response = await session.run((signal) =>
                    session.client.beginTransaction(
                        {
                            sessionId: session.id,
                            txSettings: {
                                txMode: {
                                    case:
                                        level === "REPEATABLE READ"
                                            ? "snapshotReadWrite"
                                            : "serializableReadWrite",
                                    value: {},
                                },
                            },
                        },
                        { signal },
                    ),
                )
                this.driver.checkStatus(response)
                if (!response.txMeta?.id)
                    throw new TypeORMError("YDB: missing transaction id")
                this.txId = response.txMeta.id
                this.transactionDepth = 1
                this.dataSource.logger.logQuery(
                    "START TRANSACTION",
                    undefined,
                    this,
                )
            } catch (error) {
                await this.discardSession()
                this.resetTransaction()
                throw error
            }
        }
        this.starting = start()
        try {
            await this.starting
        } finally {
            this.starting = undefined
        }
        if (this.isReleased) throw new QueryRunnerAlreadyReleasedError()
        // A failure here leaves an active transaction for the caller to roll back.
        await this.broadcaster.broadcast("AfterTransactionStart")
    }

    async commitTransaction(): Promise<void> {
        this.assertTransaction()
        this.ending = this.commit()
        try {
            await this.ending
        } finally {
            this.ending = undefined
            this.finishing = false
        }
    }

    async rollbackTransaction(): Promise<void> {
        this.assertTransaction()
        this.ending = this.rollback()
        try {
            await this.ending
        } finally {
            this.ending = undefined
            this.finishing = false
        }
    }

    async stream(): Promise<ReadStream> {
        throw new YdbNotImplementedError("stream")
    }

    async getDatabases(): Promise<string[]> {
        throw new YdbNotImplementedError("getDatabases")
    }

    async getSchemas(): Promise<string[]> {
        throw new YdbNotImplementedError("getSchemas")
    }

    async hasDatabase(): Promise<boolean> {
        throw new YdbNotImplementedError("hasDatabase")
    }

    async getCurrentDatabase(): Promise<string | undefined> {
        return this.driver.database
    }

    async hasSchema(): Promise<boolean> {
        throw new YdbNotImplementedError("hasSchema")
    }

    async getCurrentSchema(): Promise<string | undefined> {
        return undefined
    }

    async hasTable(tableOrName: Table | string): Promise<boolean> {
        await this.connect()
        const entry = await new YdbSchemaReader(this.driver).entry(
            this.getTablePath(tableOrName),
        )
        return entry?.type === this.driver.ydbScheme.Entry_Type.TABLE
    }

    async hasColumn(
        tableOrName: Table | string,
        column: TableColumn | string,
    ): Promise<boolean> {
        const tables = await this.loadTables([this.getTablePath(tableOrName)])
        return !!tables[0]?.findColumnByName(
            typeof column === "string" ? column : column.name,
        )
    }

    async createDatabase(): Promise<void> {
        throw new YdbNotImplementedError("createDatabase")
    }

    async dropDatabase(): Promise<void> {
        throw new YdbNotImplementedError("dropDatabase")
    }

    async createSchema(): Promise<void> {
        throw new YdbNotImplementedError("createSchema")
    }

    async dropSchema(): Promise<void> {
        throw new YdbNotImplementedError("dropSchema")
    }

    async createTable(
        table: Table,
        ifNotExist = false,
        createForeignKeys = true,
        createIndices = true,
    ): Promise<void> {
        this.assertDdl()
        if (ifNotExist && !this.sqlMemoryMode && (await this.hasTable(table)))
            return
        if (createForeignKeys && table.foreignKeys.length)
            throw new YdbNotImplementedError("FOREIGN KEY")
        const created = table.clone()
        created.indices = created.indices.filter(
            (index) => createIndices || index.isUnique,
        )
        this.ensureIndexNames(created)
        validateYdbTable(this.driver, created)
        await this.executeQueries(
            this.createTableSql(created, ifNotExist),
            new Query(`DROP TABLE ${this.escapeSchemaPath(table)}`),
        )
        // The schema builder retains its own table reference. Reflect inline
        // indexes there too, even when it requested separate index creation.
        for (const index of created.indices) {
            const original = table.indices.find(
                (candidate) =>
                    candidate.columnNames.join("\0") ===
                        index.columnNames.join("\0") &&
                    candidate.isUnique === index.isUnique,
            )
            if (original) original.name = index.name
        }
        if (!this.loadedTables.includes(table)) this.loadedTables.push(created)
    }

    async dropTable(
        target: Table | string,
        ifExists = false,
        _dropForeignKeys = true,
        _dropIndices = true,
    ): Promise<void> {
        this.assertDdl()
        if (ifExists && !this.sqlMemoryMode && !(await this.hasTable(target)))
            return
        const table = await this.schemaTable(target)
        await this.executeQueries(
            new Query(
                `DROP TABLE ${ifExists ? "IF EXISTS " : ""}${this.escapeSchemaPath(table)}`,
            ),
            this.createTableSql(table),
        )
        this.loadedTables = this.loadedTables.filter(
            (candidate) =>
                this.getTablePath(candidate) !== this.getTablePath(table),
        )
    }

    async createView(view: View, syncWithMetadata = false): Promise<void> {
        this.assertDdl()
        if (view.materialized)
            throw new YdbNotImplementedError("materialized views")
        const expression = this.viewExpression(view)
        const up = [
            new Query(
                `CREATE VIEW ${this.escapeSchemaPath(view)} WITH (security_invoker = TRUE) AS ${expression}`,
            ),
        ]
        const down = [new Query(`DROP VIEW ${this.escapeSchemaPath(view)}`)]
        if (syncWithMetadata) {
            up.push(this.viewMetadata(view, false))
            down.push(this.viewMetadata(view, true))
        }
        await this.executeQueries(up, down)
        this.loadedViews.push(view)
    }

    async dropView(target: View | string, ifExists = false): Promise<void> {
        this.assertDdl()
        const name = this.getTablePath(target)
        const views =
            target instanceof View ? [target] : await this.loadViews([name])
        if (!views.length) {
            if (ifExists) return
            throw new TypeORMError(`View "${name}" does not exist`)
        }
        const view = views[0]
        const up: Query[] = []
        if (await this.hasTable(this.getTypeormMetadataTableName()))
            up.push(this.viewMetadata(view, true))
        up.push(new Query(`DROP VIEW ${this.escapeSchemaPath(view)}`))
        const down = view.expression
            ? [
                  new Query(
                      `CREATE VIEW ${this.escapeSchemaPath(view)} WITH (security_invoker = TRUE) AS ${this.viewExpression(view)}`,
                  ),
              ]
            : []
        await this.executeQueries(up, down)
        this.loadedViews = this.loadedViews.filter(
            (candidate) => this.getTablePath(candidate) !== name,
        )
    }

    async renameTable(target: Table | string, newName: string): Promise<void> {
        this.assertDdl()
        const table = await this.schemaTable(target)
        const changed = table.clone()
        const parsed = this.driver.parseTableName(table)
        changed.name = newName.includes("/")
            ? newName
            : this.driver.buildTableName(newName, parsed.schema)
        changed.schema = undefined
        await this.executeQueries(
            new Query(
                `ALTER TABLE ${this.escapeSchemaPath(table)} RENAME TO ${this.escapeSchemaPath(changed)}`,
            ),
            new Query(
                `ALTER TABLE ${this.escapeSchemaPath(changed)} RENAME TO ${this.escapeSchemaPath(table)}`,
            ),
        )
        this.replaceCachedTable(table, changed)
    }

    async changeTableComment(): Promise<void> {
        throw new YdbNotImplementedError("changeTableComment")
    }

    async addColumn(
        target: Table | string,
        column: TableColumn,
    ): Promise<void> {
        this.assertDdl()
        validateYdbColumn(this.driver, column, true)
        if (column.isUnique)
            throw new YdbNotImplementedError(
                "unique indexes on existing tables",
            )
        const table = await this.schemaTable(target)
        await this.executeQueries(
            new Query(
                `ALTER TABLE ${this.escapeSchemaPath(table)} ADD COLUMN ${this.columnSql(column)}`,
            ),
            new Query(
                `ALTER TABLE ${this.escapeSchemaPath(table)} DROP COLUMN ${this.driver.escape(column.name)}`,
            ),
        )
        const changed = table.clone()
        changed.addColumn(column)
        this.replaceCachedTable(table, changed)
    }

    async addColumns(
        target: Table | string,
        columns: TableColumn[],
    ): Promise<void> {
        for (const column of columns) {
            validateYdbColumn(this.driver, column, true)
            if (column.isUnique)
                throw new YdbNotImplementedError(
                    "unique indexes on existing tables",
                )
        }
        for (const column of columns) await this.addColumn(target, column)
    }

    async renameColumn(): Promise<void> {
        throw new TypeORMError(
            "YDB: renaming columns is not supported; use an explicit data migration",
        )
    }

    async changeColumn(): Promise<void> {
        throw new TypeORMError(
            "YDB: changing existing columns is not supported; use an explicit data migration",
        )
    }

    async changeColumns(): Promise<void> {
        throw new TypeORMError(
            "YDB: changing existing columns is not supported; use an explicit data migration",
        )
    }

    async dropColumn(
        target: Table | string,
        columnOrName: TableColumn | string,
    ): Promise<void> {
        this.assertDdl()
        const table = await this.schemaTable(target)
        const column = table.findColumnByName(
            typeof columnOrName === "string" ? columnOrName : columnOrName.name,
        )
        if (!column) throw new TypeORMError("YDB: column does not exist")
        if (column.isPrimary)
            throw new YdbNotImplementedError("dropping primary key columns")
        const indices = table.indices.filter((index) =>
            index.columnNames.includes(column.name),
        )
        const up = indices.map((index) => this.dropIndexSql(table, index))
        up.push(
            new Query(
                `ALTER TABLE ${this.escapeSchemaPath(table)} DROP COLUMN ${this.driver.escape(column.name)}`,
            ),
        )
        const down = [
            new Query(
                `ALTER TABLE ${this.escapeSchemaPath(table)} ADD COLUMN ${this.columnSql(column)}`,
            ),
        ]
        // Unique indexes cannot be recreated on existing tables. Do not emit a
        // fictitious reversible migration for that operation.
        if (this.sqlMemoryMode && indices.some((index) => index.isUnique))
            throw new TypeORMError(
                "YDB: cannot generate reverse DDL for dropping a column with a unique index",
            )
        down.push(
            ...indices
                .filter((index) => !index.isUnique)
                .map((index) => this.addIndexSql(table, index)),
        )
        await this.executeQueries(up, down)
        const changed = table.clone()
        changed.removeColumn(column)
        changed.indices = changed.indices.filter(
            (index) => !index.columnNames.includes(column.name),
        )
        this.replaceCachedTable(table, changed)
    }

    async dropColumns(
        target: Table | string,
        columns: TableColumn[],
    ): Promise<void> {
        for (const column of columns) await this.dropColumn(target, column)
    }

    async createPrimaryKey(): Promise<void> {
        throw new YdbNotImplementedError("createPrimaryKey")
    }

    async updatePrimaryKeys(): Promise<void> {
        throw new YdbNotImplementedError("updatePrimaryKeys")
    }

    async dropPrimaryKey(): Promise<void> {
        throw new YdbNotImplementedError("dropPrimaryKey")
    }

    async createUniqueConstraint(): Promise<void> {
        throw new YdbNotImplementedError("createUniqueConstraint")
    }

    async createUniqueConstraints(): Promise<void> {
        throw new YdbNotImplementedError("createUniqueConstraints")
    }

    async dropUniqueConstraint(): Promise<void> {
        throw new YdbNotImplementedError("dropUniqueConstraint")
    }

    async dropUniqueConstraints(): Promise<void> {
        throw new YdbNotImplementedError("dropUniqueConstraints")
    }

    async createCheckConstraint(): Promise<void> {
        throw new YdbNotImplementedError("createCheckConstraint")
    }

    async createCheckConstraints(): Promise<void> {
        throw new YdbNotImplementedError("createCheckConstraints")
    }

    async dropCheckConstraint(): Promise<void> {
        throw new YdbNotImplementedError("dropCheckConstraint")
    }

    async dropCheckConstraints(): Promise<void> {
        throw new YdbNotImplementedError("dropCheckConstraints")
    }

    async createExclusionConstraint(): Promise<void> {
        throw new YdbNotImplementedError("createExclusionConstraint")
    }

    async createExclusionConstraints(): Promise<void> {
        throw new YdbNotImplementedError("createExclusionConstraints")
    }

    async dropExclusionConstraint(): Promise<void> {
        throw new YdbNotImplementedError("dropExclusionConstraint")
    }

    async dropExclusionConstraints(): Promise<void> {
        throw new YdbNotImplementedError("dropExclusionConstraints")
    }

    async createForeignKey(): Promise<void> {
        throw new YdbNotImplementedError("createForeignKey")
    }

    async createForeignKeys(): Promise<void> {
        throw new YdbNotImplementedError("createForeignKeys")
    }

    async dropForeignKey(): Promise<void> {
        throw new YdbNotImplementedError("dropForeignKey")
    }

    async dropForeignKeys(): Promise<void> {
        throw new YdbNotImplementedError("dropForeignKeys")
    }

    async createIndex(
        target: Table | string,
        index: TableIndex,
    ): Promise<void> {
        this.assertDdl()
        validateYdbIndex(index, false)
        const table = await this.schemaTable(target)
        if (index.columnNames.some((column) => !table.findColumnByName(column)))
            throw new TypeORMError("YDB: index references an unknown column")
        index.name ??= this.dataSource.namingStrategy.indexName(
            table,
            index.columnNames,
        )
        await this.executeQueries(
            this.addIndexSql(table, index),
            this.dropIndexSql(table, index),
        )
        const changed = table.clone()
        changed.addIndex(index)
        this.replaceCachedTable(table, changed)
    }

    async createIndices(
        target: Table | string,
        indices: TableIndex[],
    ): Promise<void> {
        for (const index of indices) validateYdbIndex(index, false)
        for (const index of indices) await this.createIndex(target, index)
    }

    async dropIndex(
        target: Table | string,
        indexOrName: TableIndex | string,
    ): Promise<void> {
        this.assertDdl()
        const table = await this.schemaTable(target)
        const index = table.indices.find(
            (candidate) =>
                candidate.name ===
                (typeof indexOrName === "string"
                    ? indexOrName
                    : indexOrName.name),
        )
        if (!index) throw new TypeORMError("YDB: index does not exist")
        await this.executeQueries(
            this.dropIndexSql(table, index),
            index.isUnique ? [] : this.addIndexSql(table, index),
        )
        const changed = table.clone()
        changed.removeIndex(index)
        for (const column of changed.columns)
            column.isUnique = changed.indices.some(
                (index) =>
                    index.isUnique &&
                    index.columnNames.length === 1 &&
                    index.columnNames[0] === column.name,
            )
        this.replaceCachedTable(table, changed)
    }

    async dropIndices(
        target: Table | string,
        indices: TableIndex[],
    ): Promise<void> {
        for (const index of indices) await this.dropIndex(target, index)
    }

    async clearTable(): Promise<void> {
        throw new YdbNotImplementedError("clearTable")
    }

    // -------------------------------------------------------------------------
    // Protected Methods
    // -------------------------------------------------------------------------

    /**
     * Creates a YDB query with typed parameters.
     * Null parameters are inlined as `NULL`, because YDB rejects untyped nulls.
     *
     * @param query
     * @param parameters
     */
    protected executeQuery(query: string, parameters: any[]) {
        if (this.finishing)
            throw new TypeORMError("YDB: transaction is finishing")
        const execute = async () => {
            if (this.isReleased) throw new QueryRunnerAlreadyReleasedError()
            if (this.transactionError) throw this.transactionError
            if (this.isTransactionActive && !this.txId)
                throw new TypeORMError(
                    "YDB: transaction has not finished starting",
                )
            const pool = await this.connect()
            const session = this.session ?? (await pool.acquire())
            try {
                if (this.isReleased) throw new QueryRunnerAlreadyReleasedError()
                this.executingSession = session
                return await executeYdbQuery(
                    this.driver,
                    session,
                    query,
                    parameters,
                    this.txId,
                )
            } catch (error) {
                if (this.isTransactionActive)
                    this.transactionError =
                        error instanceof Error
                            ? error
                            : new TypeORMError(String(error))
                throw error
            } finally {
                this.executingSession = undefined
                if (session !== this.session) pool.release(session)
            }
        }
        const result = this.queryTail.then(execute)
        this.queryTail = result.catch(() => {})
        return result
    }

    private assertTransaction(): void {
        if (this.isReleased) throw new QueryRunnerAlreadyReleasedError()
        if (!this.isTransactionActive || !this.txId || !this.session)
            throw new TransactionNotStartedError()
        if (this.finishing || this.ending)
            throw new TypeORMError("YDB: transaction is finishing")
    }

    private async commit(): Promise<void> {
        await this.broadcaster.broadcast("BeforeTransactionCommit")
        this.finishing = true
        const session = this.session!
        try {
            await this.queryTail
            if (this.transactionError) throw this.transactionError
            const response = await session.run((signal) =>
                session.client.commitTransaction(
                    { sessionId: session.id, txId: this.txId },
                    { signal },
                ),
            )
            this.driver.checkStatus(response)
        } catch (error) {
            this.transactionError =
                error instanceof Error ? error : new TypeORMError(String(error))
            throw error
        }
        // Clear state immediately after confirmed commit, before cleanup/loggers/hooks.
        this.resetTransaction()
        await this.discardSession(session)
        this.finishing = false
        this.dataSource.logger.logQuery("COMMIT", undefined, this)
        await this.broadcaster.broadcast("AfterTransactionCommit")
    }

    private async rollback(): Promise<void> {
        await this.broadcaster.broadcast("BeforeTransactionRollback")
        this.finishing = true
        try {
            await this.queryTail
            const session = this.session!
            if (session.alive) {
                const response = await session.run((signal) =>
                    session.client.rollbackTransaction(
                        { sessionId: session.id, txId: this.txId },
                        { signal },
                    ),
                )
                this.driver.checkStatus(response)
            }
            this.dataSource.logger.logQuery("ROLLBACK", undefined, this)
        } catch (error) {
            // Query failures invalidate the entire server-side transaction.
            if (!this.transactionError) throw error
        } finally {
            const session = this.session
            this.resetTransaction()
            await this.discardSession(session)
            this.finishing = false
        }
        await this.broadcaster.broadcast("AfterTransactionRollback")
    }

    private resetTransaction(): void {
        this.txId = undefined
        this.session = undefined
        this.transactionError = undefined
        this.isTransactionActive = false
        this.transactionDepth = 0
    }

    private async discardSession(session = this.session): Promise<void> {
        if (!session) return
        await session.close()
        this.driver.client?.release(session)
    }

    /**
     * Counts rows written and deleted by the query.
     *
     * @param stats
     */
    protected countAffectedRows(stats: QueryStats | undefined): number {
        let affected = 0n
        for (const phase of stats?.queryPhases ?? []) {
            for (const table of phase.tableAccess) {
                affected +=
                    (table.updates?.rows ?? 0n) + (table.deletes?.rows ?? 0n)
            }
        }
        return Number(affected)
    }

    /**
     * Finds a YDB error in the cause chain and adds nested issues to its message.
     * By default the message contains only the top level issues, which are often not informative.
     *
     * @param error
     */
    protected findYdbError(error: unknown): YDBError | undefined {
        for (let current: any = error; current; current = current.cause) {
            if (current instanceof this.driver.ydbError.YDBError) {
                const details = this.describeIssues(current.issues)
                if (details && !current.message.includes(details))
                    current.message += `: ${details}`
                return current
            }
        }

        return undefined
    }

    /**
     * Joins nested issue messages, e.g. "Type annotation / At function: KiWriteTable! / Failed to convert".
     *
     * @param issues
     */
    protected describeIssues(issues: any[] | undefined): string {
        return (issues ?? [])
            .map((issue) =>
                [issue.message, this.describeIssues(issue.issues)]
                    .filter(Boolean)
                    .join(" / "),
            )
            .join("; ")
    }

    protected async loadTables(names?: string[]): Promise<Table[]> {
        await this.connect()
        return new YdbSchemaReader(this.driver).tables(names)
    }

    protected async loadViews(names?: string[]): Promise<View[]> {
        await this.connect()
        const reader = new YdbSchemaReader(this.driver)
        const entries = (await reader.entries(names)).filter(
            (entry) => entry.type === this.driver.ydbScheme.Entry_Type.VIEW,
        )
        if (!entries.length) return []
        const metadataTable = this.getTypeormMetadataTableName()
        const definitions = (await this.hasTable(metadataTable))
            ? await this.query(
                  `SELECT name, value FROM ${this.driver.escape(metadataTable)} WHERE type = $p0`,
                  [MetadataTableType.VIEW],
              )
            : []
        return entries.map(
            (entry) =>
                new View({
                    name: entry.name,
                    expression: definitions.find(
                        (row: any) => reader.relative(row.name) === entry.name,
                    )?.value,
                }),
        )
    }

    private assertDdl(): void {
        if (this.isReleased) throw new QueryRunnerAlreadyReleasedError()
        if (this.isTransactionActive)
            throw new TypeORMError("YDB: DDL cannot run inside a transaction")
    }

    private async schemaTable(target: Table | string): Promise<Table> {
        const path = new YdbSchemaReader(this.driver).relative(
            this.getTablePath(target),
        )
        const cached = this.loadedTables.find(
            (table) =>
                new YdbSchemaReader(this.driver).relative(
                    this.getTablePath(table),
                ) === path,
        )
        if (cached) return cached
        if (target instanceof Table) {
            this.loadedTables.push(target)
            return target
        }
        return this.getCachedTable(path)
    }

    private escapeSchemaPath(target: Table | View | string): string {
        return this.driver.escape(
            new YdbSchemaReader(this.driver).relative(
                this.getTablePath(target),
            ),
        )
    }

    private columnSql(column: TableColumn): string {
        let type = this.driver.createFullType(column)
        if (column.isGenerated && column.generationStrategy === "increment") {
            type = (
                {
                    Int16: "SmallSerial",
                    Int32: "Serial",
                    Int64: "BigSerial",
                } as Record<string, string>
            )[this.driver.normalizeType(column)]
        }
        return `${this.driver.escape(column.name)} ${type}${column.isNullable ? "" : " NOT NULL"}${column.default == null ? "" : ` DEFAULT ${column.default}`}`
    }

    private ensureIndexNames(table: Table): void {
        for (const unique of table.uniques) {
            if (
                !table.indices.some(
                    (index) =>
                        index.isUnique &&
                        index.columnNames.join("\0") ===
                            unique.columnNames.join("\0"),
                )
            )
                table.indices.push(
                    new TableIndex({
                        name: unique.name,
                        columnNames: unique.columnNames,
                        isUnique: true,
                    }),
                )
        }
        for (const column of table.columns.filter(
            (column) => column.isUnique,
        )) {
            if (
                !table.indices.some(
                    (index) =>
                        index.isUnique &&
                        index.columnNames.length === 1 &&
                        index.columnNames[0] === column.name,
                )
            )
                table.indices.push(
                    new TableIndex({
                        columnNames: [column.name],
                        isUnique: true,
                    }),
                )
        }
        for (const index of table.indices)
            index.name ??= this.dataSource.namingStrategy.indexName(
                table,
                index.columnNames,
            )
    }

    private indexSql(index: TableIndex): string {
        return `INDEX ${this.driver.escape(index.name!)} GLOBAL ${index.isUnique ? "UNIQUE " : ""}SYNC ON (${index.columnNames.map((name) => this.driver.escape(name)).join(", ")})`
    }

    private createTableSql(table: Table, ifNotExist = false): Query {
        this.ensureIndexNames(table)
        const definitions = table.columns.map((column) =>
            this.columnSql(column),
        )
        definitions.push(
            `PRIMARY KEY (${table.primaryColumns.map((column) => this.driver.escape(column.name)).join(", ")})`,
        )
        definitions.push(...table.indices.map((index) => this.indexSql(index)))
        return new Query(
            `CREATE TABLE ${ifNotExist ? "IF NOT EXISTS " : ""}${this.escapeSchemaPath(table)} (${definitions.join(", ")})`,
        )
    }

    private addIndexSql(table: Table, index: TableIndex): Query {
        return new Query(
            `ALTER TABLE ${this.escapeSchemaPath(table)} ADD ${this.indexSql(index)}`,
        )
    }

    private dropIndexSql(table: Table, index: TableIndex): Query {
        return new Query(
            `ALTER TABLE ${this.escapeSchemaPath(table)} DROP INDEX ${this.driver.escape(index.name!)}`,
        )
    }

    private viewExpression(view: View): string {
        if (!view.expression)
            throw new TypeORMError(
                "YDB: view definition is unavailable; provide its expression explicitly",
            )
        if (typeof view.expression === "string") return view.expression.trim()
        const query = view.expression(this.dataSource)
        if (Object.keys(query.getParameters()).length)
            throw new TypeORMError(
                "YDB: view definitions cannot contain query parameters",
            )
        return query.getQuery().trim()
    }

    private viewMetadata(view: View, remove: boolean): Query {
        const options = {
            type: MetadataTableType.VIEW,
            name: new YdbSchemaReader(this.driver).relative(
                this.getTablePath(view),
            ),
            value: remove ? undefined : this.viewExpression(view),
        }
        return remove
            ? this.deleteTypeormMetadataSql(options)
            : new Query(
                  `INSERT INTO ${this.driver.escape(this.getTypeormMetadataTableName())} (\`type\`, \`name\`, \`value\`) VALUES ($p0, $p1, $p2)`,
                  [options.type, options.name, options.value],
              )
    }
}
