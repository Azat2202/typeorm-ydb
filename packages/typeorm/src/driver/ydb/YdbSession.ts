import { TypeORMError } from "../../error/TypeORMError"
import type { YdbDriver } from "./YdbDriver"
import type { QueryServiceDefinition } from "@ydbjs/api/query"

type QueryService = typeof QueryServiceDefinition
type QueryServiceClient = {
    [K in keyof QueryService]: (
        request: Parameters<QueryService[K]["requestSerialize"]>[0],
        options?: { signal?: AbortSignal },
    ) => QueryService[K]["responseStream"] extends true
        ? AsyncIterable<ReturnType<QueryService[K]["responseDeserialize"]>>
        : Promise<ReturnType<QueryService[K]["responseDeserialize"]>>
}

/**
 *
 * @param driver
 * @param nodeId
 */
function createQueryClient(
    driver: YdbDriver,
    nodeId?: bigint,
): QueryServiceClient {
    return driver.ydb!.createClient(
        driver.ydbQuery.QueryServiceDefinition,
        nodeId,
    )
}

/** An attached Query Service session pinned to its originating node. */
export class YdbSession {
    readonly controller = new AbortController()
    readonly client: ReturnType<typeof createQueryClient>
    private monitor?: Promise<void>
    private closing?: Promise<void>
    private tail: Promise<unknown> = Promise.resolve()

    private constructor(
        readonly driver: YdbDriver,
        readonly id: string,
        nodeId: bigint,
    ) {
        this.client = createQueryClient(driver, nodeId)
    }

    get alive(): boolean {
        return !this.controller.signal.aborted
    }

    static async open(
        driver: YdbDriver,
        parentSignal?: AbortSignal,
    ): Promise<YdbSession> {
        const client = driver.ydb!.createClient(
            driver.ydbQuery.QueryServiceDefinition,
        )
        const bootstrap = new AbortController()
        const signal = bootstrap.signal
        const timer = setTimeout(
            () =>
                bootstrap.abort(
                    new TypeORMError("YDB: session opening timed out"),
                ),
            driver.options.connectTimeout ?? 10000,
        )
        const cancel = () => bootstrap.abort(parentSignal!.reason)
        parentSignal?.addEventListener("abort", cancel, { once: true })
        if (parentSignal?.aborted) cancel()
        let session: YdbSession | undefined
        const abort = () => session?.controller.abort(signal.reason)
        try {
            signal.throwIfAborted()
            const response = await client.createSession({}, { signal })
            driver.checkStatus(response)
            if (!response.sessionId)
                throw new TypeORMError("YDB: missing session id")
            session = new YdbSession(
                driver,
                response.sessionId,
                response.nodeId,
            )
            signal.addEventListener("abort", abort, { once: true })
            signal.throwIfAborted()
            const stream = session.client.attachSession(
                { sessionId: session.id },
                { signal: session.controller.signal },
            )
            const iterator = stream[Symbol.asyncIterator]()
            const first = await iterator.next()
            signal.throwIfAborted()
            if (first.done)
                throw new TypeORMError(
                    "YDB: attach stream closed before acknowledgement",
                )
            driver.checkStatus(first.value)
            session.monitor = session.watch(iterator)
            return session
        } catch (error) {
            await session?.close()
            throw error
        } finally {
            signal.removeEventListener("abort", abort)
            parentSignal?.removeEventListener("abort", cancel)
            clearTimeout(timer)
        }
    }

    /**
     * Serializes RPCs; subscribers must run outside this queue.
     *
     * @param operation
     */
    run<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
        const result = this.tail.then(() => {
            this.controller.signal.throwIfAborted()
            return operation(this.controller.signal)
        })
        this.tail = result.catch(() => {})
        return result
    }

    private async watch(iterator: AsyncIterator<any>): Promise<void> {
        try {
            for (;;) {
                const part = await iterator.next()
                if (part.done)
                    throw new TypeORMError("YDB: attach stream closed")
                this.driver.checkStatus(part.value)
            }
        } catch (error) {
            this.controller.abort(error)
        } finally {
            await iterator.return?.().catch(() => {})
        }
    }

    close(): Promise<void> {
        this.closing ??= Promise.resolve().then(() => this.closeSession())
        return this.closing
    }

    private async closeSession(): Promise<void> {
        this.controller.abort(new TypeORMError("YDB: session closed"))
        try {
            const response = await this.client.deleteSession(
                { sessionId: this.id },
                { signal: AbortSignal.timeout(5000) },
            )
            this.driver.checkStatus(response)
        } catch (error) {
            this.driver.dataSource.logger.log(
                "warn",
                `YDB session cleanup failed: ${error}`,
                undefined,
            )
        }
        await this.monitor
    }
}
