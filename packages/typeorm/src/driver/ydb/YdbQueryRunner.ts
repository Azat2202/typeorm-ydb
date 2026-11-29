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
import type { Table } from "../../schema-builder/table/Table"
import type { View } from "../../schema-builder/view/View"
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
        throw new YdbNotImplementedError("getCurrentDatabase")
    }

    async hasSchema(): Promise<boolean> {
        throw new YdbNotImplementedError("hasSchema")
    }

    async getCurrentSchema(): Promise<string | undefined> {
        throw new YdbNotImplementedError("getCurrentSchema")
    }

    async hasTable(): Promise<boolean> {
        throw new YdbNotImplementedError("hasTable")
    }

    async hasColumn(): Promise<boolean> {
        throw new YdbNotImplementedError("hasColumn")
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

    async createTable(): Promise<void> {
        throw new YdbNotImplementedError("createTable")
    }

    async dropTable(): Promise<void> {
        throw new YdbNotImplementedError("dropTable")
    }

    async createView(): Promise<void> {
        throw new YdbNotImplementedError("createView")
    }

    async dropView(): Promise<void> {
        throw new YdbNotImplementedError("dropView")
    }

    async renameTable(): Promise<void> {
        throw new YdbNotImplementedError("renameTable")
    }

    async changeTableComment(): Promise<void> {
        throw new YdbNotImplementedError("changeTableComment")
    }

    async addColumn(): Promise<void> {
        throw new YdbNotImplementedError("addColumn")
    }

    async addColumns(): Promise<void> {
        throw new YdbNotImplementedError("addColumns")
    }

    async renameColumn(): Promise<void> {
        throw new YdbNotImplementedError("renameColumn")
    }

    async changeColumn(): Promise<void> {
        throw new YdbNotImplementedError("changeColumn")
    }

    async changeColumns(): Promise<void> {
        throw new YdbNotImplementedError("changeColumns")
    }

    async dropColumn(): Promise<void> {
        throw new YdbNotImplementedError("dropColumn")
    }

    async dropColumns(): Promise<void> {
        throw new YdbNotImplementedError("dropColumns")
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

    async createIndex(): Promise<void> {
        throw new YdbNotImplementedError("createIndex")
    }

    async createIndices(): Promise<void> {
        throw new YdbNotImplementedError("createIndices")
    }

    async dropIndex(): Promise<void> {
        throw new YdbNotImplementedError("dropIndex")
    }

    async dropIndices(): Promise<void> {
        throw new YdbNotImplementedError("dropIndices")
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

    protected async loadTables(): Promise<Table[]> {
        throw new YdbNotImplementedError("loadTables")
    }

    protected async loadViews(): Promise<View[]> {
        throw new YdbNotImplementedError("loadViews")
    }
}
