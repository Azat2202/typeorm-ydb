import { TypeORMError } from "../../error/TypeORMError"
import type { YdbDriver } from "./YdbDriver"
import { YdbSession } from "./YdbSession"

/** Bounded pool shared by implicit queries and pinned transactions. No query retries. */
export class YdbSessionPool {
    private readonly sessions = new Set<YdbSession>()
    private readonly idle: YdbSession[] = []
    private readonly pending = new Set<Promise<void>>()
    private readonly cleanup = new Set<Promise<void>>()
    private readonly waiters: {
        resolve: (session: YdbSession) => void
        reject: (error: unknown) => void
    }[] = []
    private readonly maxSize: number
    private readonly maxWaiting: number
    private readonly acquireTimeout: number
    private readonly controller = new AbortController()
    private closed = false
    private closing?: Promise<void>

    constructor(private readonly driver: YdbDriver) {
        const {
            maxSize = 100,
            minSize = 0,
            waitQueueFactor = 8,
            acquireTimeout = 10000,
        } = driver.options.poolOptions ?? {}
        if (
            !Number.isSafeInteger(maxSize) ||
            maxSize < 1 ||
            !Number.isSafeInteger(minSize) ||
            minSize < 0 ||
            minSize > maxSize ||
            !Number.isSafeInteger(waitQueueFactor) ||
            waitQueueFactor < 1
        )
            throw new TypeORMError("YDB: invalid pool options")
        if (!Number.isSafeInteger(acquireTimeout) || acquireTimeout < 1)
            throw new TypeORMError("YDB: invalid session acquire timeout")
        this.maxSize = maxSize
        this.maxWaiting = maxSize * waitQueueFactor
        this.acquireTimeout = acquireTimeout
    }

    acquire(): Promise<YdbSession> {
        if (this.closed)
            return Promise.reject(new TypeORMError("YDB: session pool closed"))
        if (this.waiters.length >= this.maxWaiting)
            return Promise.reject(
                new TypeORMError("YDB: session wait queue full"),
            )
        return new Promise((resolve, reject) => {
            let settled = false
            const timer = setTimeout(
                () =>
                    waiter.reject(
                        new TypeORMError("YDB: session acquisition timed out"),
                    ),
                this.acquireTimeout,
            )
            const waiter = {
                resolve: (session: YdbSession) => {
                    if (settled) {
                        this.release(session)
                        return
                    }
                    settled = true
                    clearTimeout(timer)
                    resolve(session)
                },
                reject: (error: unknown) => {
                    if (settled) return
                    settled = true
                    clearTimeout(timer)
                    const index = this.waiters.indexOf(waiter)
                    if (index >= 0) this.waiters.splice(index, 1)
                    reject(error)
                },
            }
            this.waiters.push(waiter)
            this.dispatch()
        })
    }

    release(session: YdbSession): void {
        if (!this.sessions.has(session)) return
        if (this.closed || !session.alive) {
            this.sessions.delete(session)
            this.closeSession(session)
        } else if (!this.idle.includes(session)) {
            this.idle.push(session)
        }
        this.dispatch()
    }

    private dispatch(): void {
        if (this.closed) return
        while (this.waiters.length) {
            const session = this.idle.pop()
            if (session) {
                if (!session.alive) {
                    this.sessions.delete(session)
                    this.closeSession(session)
                    continue
                }
                this.waiters.shift()!.resolve(session)
                continue
            }
            if (this.sessions.size + this.pending.size >= this.maxSize) return
            const waiter = this.waiters.shift()!
            const opening = YdbSession.open(this.driver, this.controller.signal)
                .then(async (created) => {
                    if (this.closed) {
                        await created.close()
                        waiter.reject(
                            new TypeORMError("YDB: session pool closed"),
                        )
                    } else {
                        this.sessions.add(created)
                        const died = () => {
                            this.sessions.delete(created)
                            const index = this.idle.indexOf(created)
                            if (index >= 0) this.idle.splice(index, 1)
                            this.closeSession(created)
                            this.dispatch()
                        }
                        created.controller.signal.addEventListener(
                            "abort",
                            died,
                            { once: true },
                        )
                        if (!created.alive) {
                            died()
                            await created.close()
                            waiter.reject(created.controller.signal.reason)
                        } else waiter.resolve(created)
                    }
                }, waiter.reject)
                .finally(() => {
                    this.pending.delete(opening)
                    this.dispatch()
                })
            this.pending.add(opening)
        }
    }

    close(): Promise<void> {
        if (this.closing) return this.closing
        this.closed = true
        this.controller.abort(new TypeORMError("YDB: session pool closed"))
        for (const waiter of this.waiters.splice(0))
            waiter.reject(new TypeORMError("YDB: session pool closed"))
        this.closing = Promise.allSettled([
            ...this.pending,
            ...this.cleanup,
            ...Array.from(this.sessions, (session) => session.close()),
        ]).then(() => {
            this.sessions.clear()
            this.idle.length = 0
        })
        return this.closing
    }

    private closeSession(session: YdbSession): void {
        const closing = session.close()
        this.cleanup.add(closing)
        void closing.finally(() => this.cleanup.delete(closing)).catch(() => {})
    }
}
