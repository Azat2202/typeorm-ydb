import { expect } from "chai"
import sinon from "sinon"
import { DataSource } from "../../../src/data-source/DataSource"
import type { YdbDriver } from "../../../src/driver/ydb/YdbDriver"
import {
    encodeYdbSpecial,
    decodeYdbValue,
} from "../../../src/driver/ydb/YdbValueCodec"
import { YdbSession } from "../../../src/driver/ydb/YdbSession"
import { YdbSessionPool } from "../../../src/driver/ydb/YdbSessionPool"
import { executeYdbQuery } from "../../../src/driver/ydb/YdbQueryExecutor"
import { withYdbRetry } from "../../../src/driver/ydb/YdbTransactionRetry"

describe("YDB wire codecs", () => {
    const source = new DataSource({
        type: "ydb",
        connectionString: "grpc://localhost:2136/local",
    })
    const driver = source.driver as YdbDriver
    const encode = (type: string, value: unknown, precision = 22, scale = 9) =>
        encodeYdbSpecial(type, value, driver.ydbValueApi, precision, scale)
    const roundTrip = (
        type: string,
        input: unknown,
        precision = 22,
        scale = 9,
    ) => {
        const value = encode(type, input, precision, scale)
        return decodeYdbValue(
            value.encode(),
            value.type.encode(),
            driver.ydbValueApi,
            driver.ydbValueModules,
        )
    }

    it("preserves signed Decimal values, scale, and all 35 digits", () => {
        for (const value of [
            "0.000000000",
            "1.000000000",
            "-0.000000001",
            "99999999999999999999999999.999999999",
            "-99999999999999999999999999.999999999",
        ])
            expect(roundTrip("Decimal", value, 35, 9)).to.equal(value)
        expect(roundTrip("Decimal", "-123", 3, 0)).to.equal("-123")
        expect(roundTrip("Decimal", "-0", 1, 0)).to.equal("0")
    })

    it("rejects rounding, overflow, invalid metadata, and floating point inputs", () => {
        expect(() => encode("Decimal", "1.234", 5, 2)).to.throw("scale")
        expect(() => encode("Decimal", "1000", 5, 2)).to.throw("precision")
        expect(() => encode("Decimal", 0.1)).to.throw("string")
        for (const value of ["NaN", "Inf", "-Inf", "1e3", "", "bad"])
            expect(() => encode("Decimal", value)).to.throw()
        for (const [precision, scale] of [
            [0, 0],
            [36, 0],
            [2, 3],
            [2, -1],
            [2.5, 0],
        ])
            expect(() => encode("Decimal", "0", precision, scale)).to.throw()
    })

    it("encodes signed intervals as int64 without number conversion", () => {
        for (const name of ["Interval", "Interval64"]) {
            expect(roundTrip(name, "-4294967296")).to.equal("-4294967296")
            expect(roundTrip(name, 0n)).to.equal("0")
            expect(encode(name, "4294967296").encode().value.case).to.equal(
                "int64Value",
            )
            expect(() => encode(name, "1.2")).to.throw()
        }
        expect(roundTrip("Interval64", "9007199254740993")).to.equal(
            "9007199254740993",
        )
        expect(() => encode("Interval", "4291747200000000")).to.throw(
            "out of range",
        )
        expect(() => encode("Interval64", "9223372036854775807")).to.throw(
            "out of range",
        )
    })

    it("round trips pre-epoch and extended-year timestamps losslessly", () => {
        for (const value of [
            "1969-12-31T23:59:59.999999Z",
            "1970-01-01T00:00:00.000001Z",
            "+100000-01-02T03:04:05.123456Z",
            "-000001-01-02T03:04:05.000000Z",
        ])
            expect(roundTrip("Timestamp64", value)).to.equal(value)
        expect(roundTrip("Datetime64", "1960-01-02T03:04:05Z")).to.equal(
            "1960-01-02T03:04:05Z",
        )
        for (const value of [
            "1960-01-02",
            "0000-02-29",
            "-000001-01-02",
            "+100000-01-02",
        ])
            expect(roundTrip("Date32", value)).to.equal(value)
        for (const value of ["2020-02-30", "2020-13-01", "invalid"])
            expect(() => encode("Date32", value)).to.throw()
        expect(() => encode("Datetime64", "2020-01-01T00:00:00.1Z")).to.throw(
            "second precision",
        )
        expect(() =>
            encode("Timestamp64", "2020-01-01T00:00:00.1234567Z"),
        ).to.throw()
    })

    it("decodes Decimal nested in optional, list, tuple, struct and dict", () => {
        const decimal = encode("Decimal", "-1.25", 5, 2)
        const type: any = decimal.type.encode()
        const value: any = decimal.encode()
        const decode = (value: any, type: any) =>
            decodeYdbValue(
                value,
                type,
                driver.ydbValueApi,
                driver.ydbValueModules,
            )
        const optional: any = {
            type: { case: "optionalType", value: { item: type } },
        }
        expect(decode(value, optional)).to.equal("-1.25")
        expect(
            decode({ value: { case: "nullFlagValue", value: 0 } }, optional),
        ).to.equal(null)
        expect(
            decode({ value: { case: "nestedValue", value } }, optional),
        ).to.equal("-1.25")
        expect(
            decode(
                { items: [value] },
                { type: { case: "listType", value: { item: optional } } },
            ),
        ).to.deep.equal(["-1.25"])
        expect(
            decode(
                { items: [value] },
                { type: { case: "tupleType", value: { elements: [type] } } },
            ),
        ).to.deep.equal(["-1.25"])
        expect(
            decode(
                { items: [value] },
                {
                    type: {
                        case: "structType",
                        value: { members: [{ name: "d", type }] },
                    },
                },
            ),
        ).to.deep.equal({ d: "-1.25" })
        expect(
            decode(
                { pairs: [{ key: value, payload: value }] },
                {
                    type: {
                        case: "dictType",
                        value: { key: type, payload: type },
                    },
                },
            ),
        ).to.deep.equal(new Map([["-1.25", "-1.25"]]))
    })

    it("keeps NULL assignments distinct from predicates", () => {
        const [sql] = driver.escapeQueryWithParameters(
            "UPDATE `x` SET `a` = :a, `b` = (SELECT 1), `c` = :c WHERE `d` = :d",
            { a: null, c: null, d: null },
        )
        expect(sql).to.equal(
            "UPDATE `x` SET `a` = NULL, `b` = (SELECT 1), `c` = NULL WHERE `d` IS NULL",
        )
    })
})

describe("YDB session pool and executor", () => {
    const driver = new DataSource({
        type: "ydb",
        connectionString: "grpc://localhost:2136/local",
        poolOptions: { maxSize: 1, waitQueueFactor: 1 },
    }).driver as YdbDriver
    const fakeSession = () => {
        const controller = new AbortController()
        return {
            controller,
            get alive() {
                return !controller.signal.aborted
            },
            close: sinon.stub().callsFake(async () => {
                controller.abort()
            }),
        } as unknown as YdbSession
    }
    afterEach(() => sinon.restore())

    it("enforces capacity, reuses sessions, and bounds waiting", async () => {
        const session = fakeSession()
        const open = sinon.stub(YdbSession, "open").resolves(session)
        const pool = new YdbSessionPool(driver)
        const first = await pool.acquire()
        const second = pool.acquire()
        await expect(pool.acquire()).to.be.rejectedWith("queue full")
        pool.release(first)
        expect(await second).to.equal(first)
        expect(open.callCount).to.equal(1)
        await pool.close()
        await pool.close()
        await expect(pool.acquire()).to.be.rejectedWith("closed")
    })

    it("bounds acquisition time and removes timed-out waiters", async () => {
        const clock = sinon.useFakeTimers()
        const session = fakeSession()
        sinon.stub(YdbSession, "open").resolves(session)
        const pool = new YdbSessionPool(driver)
        const first = await pool.acquire()
        const waiting = expect(pool.acquire()).to.be.rejectedWith(
            "acquisition timed out",
        )
        await clock.tickAsync(10000)
        await waiting
        pool.release(first)
        expect(await pool.acquire()).to.equal(first)
        await pool.close()
    })

    it("replaces a dead pinned session and wakes a waiter", async () => {
        const first = fakeSession()
        const second = fakeSession()
        sinon
            .stub(YdbSession, "open")
            .onFirstCall()
            .resolves(first)
            .onSecondCall()
            .resolves(second)
        const pool = new YdbSessionPool(driver)
        await pool.acquire()
        const waiting = pool.acquire()
        first.controller.abort(new Error("lost attach"))
        expect(await waiting).to.equal(second)
        await pool.close()
    })

    it("closes a session created concurrently with pool shutdown", async () => {
        let finish!: (session: YdbSession) => void
        sinon.stub(YdbSession, "open").returns(
            new Promise((resolve) => {
                finish = resolve
            }),
        )
        const pool = new YdbSessionPool(driver)
        const acquire = pool.acquire()
        const rejected = expect(acquire).to.be.rejectedWith("closed")
        const closed = pool.close()
        const created = fakeSession()
        finish(created)
        await rejected
        await closed
        expect((created.close as sinon.SinonStub).called).to.equal(true)
    })

    it("assembles stream chunks, retains schemas and never retries errors", async () => {
        const decimal = encodeYdbSpecial(
            "Decimal",
            "1.25",
            driver.ydbValueApi,
            5,
            2,
        )
        const column = { name: "d", type: decimal.type.encode() }
        const success = driver.ydbStatus.SUCCESS
        let calls = 0
        const session: any = {
            id: "s",
            run: (fn: any) => fn(new AbortController().signal),
            client: {
                executeQuery: async function* () {
                    calls++
                    yield {
                        status: success,
                        issues: [],
                        resultSetIndex: 0n,
                        resultSet: {
                            columns: [column],
                            rows: [{ items: [decimal.encode()] }],
                        },
                    }
                    yield {
                        status: success,
                        issues: [],
                        resultSetIndex: 0n,
                        resultSet: {
                            columns: [],
                            rows: [{ items: [decimal.encode()] }],
                        },
                    }
                },
            },
        }
        const result = await executeYdbQuery(driver, session, "SELECT 1", [])
        expect(result.resultSets).to.deep.equal([
            [{ d: "1.25" }, { d: "1.25" }],
        ])
        session.client.executeQuery = async function* () {
            calls++
            yield {
                status: success,
                issues: [],
                resultSetIndex: 0n,
                resultSet: {
                    columns: [column],
                    rows: [{ items: [decimal.encode()] }],
                },
            }
            yield { status: driver.ydbStatus.ABORTED, issues: [] }
        }
        await expect(
            executeYdbQuery(driver, session, "SELECT 1", []),
        ).to.be.rejected.and.eventually.have.property(
            "code",
            driver.ydbStatus.ABORTED,
        )
        expect(calls).to.equal(2)
        session.client.executeQuery = async function* () {
            yield {
                status: success,
                issues: [],
                resultSetIndex: 0n,
                resultSet: { columns: [column], rows: [], truncated: true },
            }
        }
        await expect(
            executeYdbQuery(driver, session, "SELECT 1", []),
        ).to.be.rejectedWith("truncated")
    })
})

describe("YDB attached sessions", () => {
    let driver: YdbDriver
    let client: any
    let routing: sinon.SinonStub
    beforeEach(() => {
        driver = new DataSource({
            type: "ydb",
            connectionString: "grpc://localhost:2136/local",
        }).driver as YdbDriver
        const success = driver.ydbStatus.SUCCESS
        client = {
            createSession: sinon.stub().resolves({
                status: success,
                issues: [],
                sessionId: "session",
                nodeId: 7n,
            }),
            deleteSession: sinon
                .stub()
                .resolves({ status: success, issues: [] }),
            attachSession: (_: unknown, options: { signal: AbortSignal }) =>
                (async function* () {
                    yield { status: success, issues: [] }
                    await new Promise((_, reject) => {
                        const aborted = () => reject(options.signal.reason)
                        options.signal.addEventListener("abort", aborted, {
                            once: true,
                        })
                        if (options.signal.aborted) aborted()
                    })
                })(),
        }
        routing = sinon.stub().returns(client)
        driver.ydb = { createClient: routing } as any
    })
    afterEach(() => sinon.restore())

    it("waits for attach, pins the node, serializes RPCs and closes once", async () => {
        const session = await YdbSession.open(driver)
        expect(session.alive).to.equal(true)
        expect(routing.secondCall.args[1]).to.equal(7n)
        let finish!: () => void
        const order: number[] = []
        const first = session.run(async () => {
            order.push(1)
            await new Promise<void>((resolve) => {
                finish = resolve
            })
            order.push(2)
        })
        const second = session.run(async () => {
            order.push(3)
        })
        await Promise.resolve()
        expect(order).to.deep.equal([1])
        finish()
        await Promise.all([first, second])
        expect(order).to.deep.equal([1, 2, 3])
        await Promise.all([session.close(), session.close()])
        expect(session.alive).to.equal(false)
        expect(client.deleteSession.calledOnce).to.equal(true)
        await expect(session.run(async () => 1)).to.be.rejected
    })

    it("deletes a created session if attach fails", async () => {
        client.attachSession = async function* () {
            yield { status: driver.ydbStatus.BAD_SESSION, issues: [] }
        }
        await expect(YdbSession.open(driver)).to.be.rejected
        expect(client.deleteSession.calledOnce).to.equal(true)
    })

    it("marks the session broken when the attach stream ends", async () => {
        client.attachSession = async function* () {
            yield { status: driver.ydbStatus.SUCCESS, issues: [] }
        }
        const session = await YdbSession.open(driver)
        // Drain the monitor's already-completed iterator without wall-clock sleeps.
        await Promise.resolve()
        await Promise.resolve()
        expect(session.alive).to.equal(false)
        await session.close()
    })

    it("maps default and explicit isolation independently on every transaction", async () => {
        driver.dataSource = new DataSource({
            type: "ydb",
            connectionString: "grpc://localhost:2136/local",
            isolationLevel: "REPEATABLE READ",
        })
        driver.client = new YdbSessionPool(driver)
        const success = driver.ydbStatus.SUCCESS
        client.beginTransaction = sinon
            .stub()
            .resolves({ status: success, issues: [], txMeta: { id: "tx" } })
        client.rollbackTransaction = sinon
            .stub()
            .resolves({ status: success, issues: [] })
        const runner = driver.createQueryRunner("master")
        try {
            await runner.startTransaction()
            expect(
                client.beginTransaction.firstCall.args[0].txSettings.txMode
                    .case,
            ).to.equal("snapshotReadWrite")
            await runner.rollbackTransaction()
            await runner.startTransaction("SERIALIZABLE")
            expect(
                client.beginTransaction.secondCall.args[0].txSettings.txMode
                    .case,
            ).to.equal("serializableReadWrite")
            await runner.rollbackTransaction()
        } finally {
            await runner.release()
            await driver.client.close()
        }
    })
})

describe("YDB explicit retry policy", () => {
    const source = new DataSource({
        type: "ydb",
        connectionString: "grpc://localhost:2136/local",
    })
    const driver = source.driver as YdbDriver
    afterEach(() => sinon.restore())
    const runner = () => {
        const result: any = {
            isTransactionActive: false,
            manager: {},
            release: sinon.stub().resolves(),
        }
        result.startTransaction = sinon.stub().callsFake(async () => {
            result.isTransactionActive = true
        })
        result.rollbackTransaction = sinon.stub().callsFake(async () => {
            result.isTransactionActive = false
        })
        result.commitTransaction = sinon.stub().callsFake(async () => {
            result.isTransactionActive = false
        })
        return result
    }

    it("bounds attempts and preserves the original error", async () => {
        const created: any[] = []
        sinon.stub(source, "createQueryRunner").callsFake(() => {
            const r = runner()
            created.push(r)
            return r
        })
        const error = new driver.ydbError.YDBError(driver.ydbStatus.ABORTED, [])
        let caught: unknown
        try {
            await withYdbRetry(
                source,
                async () => {
                    throw error
                },
                { maxAttempts: 2, backoffMs: 0 },
            )
        } catch (e) {
            caught = e
        }
        expect(caught).to.equal(error)
        expect(created).to.have.length(2)
        expect(
            created.every(
                (r) => r.release.calledOnce && r.rollbackTransaction.calledOnce,
            ),
        ).to.equal(true)
    })

    it("does not retry application errors or uncertain commits", async () => {
        for (const error of [
            new Error("application"),
            new driver.ydbError.YDBError(driver.ydbStatus.UNDETERMINED, []),
        ]) {
            const create = sinon
                .stub(source, "createQueryRunner")
                .callsFake(runner)
            await expect(
                withYdbRetry(source, async () => {
                    throw error
                }),
            ).to.be.rejected
            expect(create.callCount).to.equal(1)
            create.restore()
        }
    })

    it("does not replay an error raised after successful commit", async () => {
        const r = runner()
        r.commitTransaction.callsFake(async () => {
            r.isTransactionActive = false
            throw new driver.ydbError.YDBError(driver.ydbStatus.ABORTED, [])
        })
        const create = sinon.stub(source, "createQueryRunner").returns(r)
        await expect(withYdbRetry(source, async () => 1)).to.be.rejected
        expect(create.calledOnce).to.equal(true)
        expect(r.rollbackTransaction.called).to.equal(false)
    })

    it("honors cancellation before starting a transaction", async () => {
        const create = sinon.stub(source, "createQueryRunner").callsFake(runner)
        const controller = new AbortController()
        controller.abort(new Error("cancelled"))
        await expect(
            withYdbRetry(source, async () => 1, { signal: controller.signal }),
        ).to.be.rejectedWith("cancelled")
        expect(create.called).to.equal(false)
    })
})
