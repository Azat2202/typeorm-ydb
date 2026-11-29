import type { DataSource } from "../../data-source/DataSource"
import type { EntityManager } from "../../entity-manager/EntityManager"
import { TypeORMError } from "../../error/TypeORMError"
import type { IsolationLevel } from "../types/IsolationLevel"
import { YdbDriver } from "./YdbDriver"

export interface YdbTransactionRetryOptions {
    /** Total number of attempts, including the first. Default 3. */
    maxAttempts?: number
    /** Initial backoff in milliseconds. Default 10; capped at 1000. */
    backoffMs?: number
    isolationLevel?: IsolationLevel
    /** Cancels waiting and prevents new attempts; does not interrupt a running callback. */
    signal?: AbortSignal
}

/**
 * Explicitly replays a complete transaction on confirmed YDB ABORTED only.
 * The callback and subscribers may run more than once: do not perform external
 * side effects, and recreate mutable entities inside the callback on each attempt.
 *
 * @param dataSource
 * @param callback
 * @param options
 */
export async function withYdbRetry<T>(
    dataSource: DataSource,
    callback: (manager: EntityManager) => Promise<T>,
    options: YdbTransactionRetryOptions = {},
): Promise<T> {
    if (!(dataSource.driver instanceof YdbDriver))
        throw new TypeORMError("withYdbRetry requires a YDB data source")
    const { maxAttempts = 3, backoffMs = 10, signal } = options
    if (
        !Number.isSafeInteger(maxAttempts) ||
        maxAttempts < 1 ||
        !Number.isFinite(backoffMs) ||
        backoffMs < 0
    )
        throw new TypeORMError("YDB: invalid transaction retry options")
    const driver = dataSource.driver
    for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted()
        const runner = dataSource.createQueryRunner()
        let committed = false
        try {
            await runner.startTransaction(options.isolationLevel)
            const result = await callback(runner.manager)
            await runner.commitTransaction()
            committed = true
            return result
        } catch (error) {
            // AfterTransactionCommit can throw after the commit succeeded. The
            // runner has already cleared its active flag; never replay that case.
            const active = runner.isTransactionActive
            try {
                if (active) await runner.rollbackTransaction()
            } catch {}
            let native: any = error
            const seen = new Set<unknown>()
            while (
                native &&
                !seen.has(native) &&
                !(native instanceof driver.ydbError.YDBError)
            ) {
                seen.add(native)
                native = native.cause ?? native.driverError
            }
            if (
                committed ||
                !active ||
                !(native instanceof driver.ydbError.YDBError) ||
                native?.code !== driver.ydbStatus.ABORTED ||
                attempt + 1 >= maxAttempts
            )
                throw error
        } finally {
            await runner.release()
        }
        await waitForRetry(
            Math.random() *
                Math.min(1000, backoffMs * 2 ** Math.min(attempt, 30)),
            signal,
        )
    }
}

/**
 *
 * @param delay
 * @param signal
 */
function waitForRetry(delay: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer)
            signal?.removeEventListener("abort", onAbort)
            reject(signal?.reason)
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort)
            resolve()
        }, delay)
        signal?.addEventListener("abort", onAbort, { once: true })
    })
}
